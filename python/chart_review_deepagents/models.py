# chart_review_deepagents/models.py
from . import registry
from .llm_retry import call_with_retry, call_with_retry_sync


class _RetryingModelMixin:
    """Wrap the per-call LLM invocation with the bounded transient-error
    retry policy in llm_retry.py. Composed with a LangChain chat model class
    (see the Azure/vLLM classes below) so ONLY the individual `_generate` /
    `_agenerate` call is retried — never the whole agent turn, never a tool
    call. `super()._agenerate`/`super()._generate` is the same method the
    unwrapped class would have run; wrapping it here just re-issues that
    exact call on a transient failure (see llm_retry.py for why this layer,
    not the SDK's own max_retries, has to catch the gateway-504 case).

    IMPORTANT: signatures are declared explicitly (messages, stop, run_manager,
    **kwargs) rather than `*args, **kwargs`. langchain_core decides whether to
    pass `run_manager` at all via
    `inspect.signature(self._generate).parameters.get("run_manager")` — a
    `*args, **kwargs` override has no literal `run_manager` parameter name, so
    that check would come back False and langchain would silently call us
    WITHOUT run_manager, breaking callback/tracing threading. Matching the
    real `_generate`/`_agenerate` signature keeps that gate honest."""

    async def _agenerate(self, messages, stop=None, run_manager=None, **kwargs):
        return await call_with_retry(
            super()._agenerate, messages, stop=stop, run_manager=run_manager, **kwargs
        )

    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        return call_with_retry_sync(
            super()._generate, messages, stop=stop, run_manager=run_manager, **kwargs
        )


class _ReasoningCaptureMixin:
    """Put back the model's thinking, which langchain_openai throws away.

    `langchain_openai` targets the official OpenAI response schema; its
    `_convert_dict_to_message` copies only `function_call` and `audio` into
    `additional_kwargs`. A vLLM server started with `--reasoning-parser`
    splits the model's chain of thought out of `content` into a sibling field
    — `reasoning` on vLLM 0.31, `reasoning_content` on earlier builds — and
    that field is dropped before any caller can see it. The 2026-10-26 Qwen
    run lost every chain of thought this way: the transcripts contain tool
    calls and commit-time rationales and no thinking at all.

    Re-read the raw response and hang the text back on the message under the
    stable key `reasoning_content`, whichever name the server used. Capturing
    is best-effort: nothing here may fail a run.
    """

    # vLLM >=0.31 renamed the field. Tried in this order, first hit wins, so
    # `reasoning` (the current spelling) takes precedence over the legacy
    # `reasoning_content` if a server ever sends both.
    _REASONING_KEYS = ("reasoning", "reasoning_content")

    def _create_chat_result(self, response, generation_info=None):
        result = super()._create_chat_result(response, generation_info)
        if not result.generations:
            return result

        # The token count is the ONLY thing that distinguishes "the model did
        # not think" from "we failed to capture what it thought", so it is
        # extracted in its own try: a failure in the text path must not take
        # the discriminator down with it. Every generation then carries an
        # explicit `reasoning_capture` status, so a downstream count of zero
        # reasoning events is self-describing instead of ambiguous.
        raw = None
        try:
            if isinstance(response, dict):
                raw = response
            else:
                raw = response.model_dump(
                    exclude={"choices": {"__all__": {"message": {"parsed"}}}},
                    warnings=False,
                )
            tokens = ((raw.get("usage") or {})
                      .get("completion_tokens_details") or {}).get("reasoning_tokens")
            if tokens:
                result.generations[0].message.additional_kwargs["reasoning_tokens"] = tokens
        except Exception as e:  # noqa: BLE001 — capture may never fail a run
            self._mark_capture(result, f"error:{type(e).__name__}")
            return result

        try:
            choices = (raw or {}).get("choices") or []
            for gen, choice in zip(result.generations, choices):
                msg = (choice or {}).get("message") or {}
                text = next(
                    (msg[k] for k in self._REASONING_KEYS
                     if isinstance(msg.get(k), str) and msg[k].strip()),
                    None,
                )
                if text:
                    gen.message.additional_kwargs["reasoning_content"] = text
                    gen.message.additional_kwargs["reasoning_capture"] = "ok"
                else:
                    gen.message.additional_kwargs["reasoning_capture"] = "absent"
        except Exception as e:  # noqa: BLE001 — capture may never fail a run
            self._mark_capture(result, f"error:{type(e).__name__}")
        return result

    @staticmethod
    def _mark_capture(result, status):
        """Record why no reasoning is attached, on every generation that has
        not already been marked. Written once per failure so the transcript
        says which of the three states it is in."""
        for gen in result.generations:
            gen.message.additional_kwargs.setdefault("reasoning_capture", status)


def make_model(model_key=None, serial_tool_calls=True):
    """Build a LangChain chat model for a registry key. When model_key is None,
    use the registry's default entry. The registry resolves the key to a
    backend + connection (Azure or vLLM); see registry.py for the contract.

    serial_tool_calls: when True (default), force ONE tool call per turn on the
    Azure path (parallel_tool_calls=False) so the tool_calls array can't overflow
    Azure's 128 cap — needed for the note-heavy single-call path. Per-item mode
    passes False: its conversations are short (one item, well under the cap) and
    parallel batching is far cheaper (fewer turns -> fewer context re-sends)."""
    if model_key is None:
        _, model_key = registry.list_models()
        if model_key is None:
            raise ValueError(
                "no model available — set AZURE_OPENAI_* in .env, or start a "
                "vLLM server and add it to python/models.json")
    conn = registry.resolve(model_key)
    if conn["backend"] == "azure":
        from langchain_openai import AzureChatOpenAI

        # Force ONE tool call per turn. Azure/OpenAI cap a single assistant
        # message's tool_calls array at 128; on note-heavy patients the agent
        # otherwise emits a huge parallel batch (we saw 1364) and the request is
        # rejected with a 400, aborting the patient. parallel_tool_calls is a
        # bind_tools-time param (no constructor field), and create_deep_agent
        # binds tools internally — so we override bind_tools to inject it.
        class _SerialToolCallsAzure(_RetryingModelMixin, AzureChatOpenAI):
            def bind_tools(self, tools, **kwargs):
                kwargs.setdefault("parallel_tool_calls", False)
                return super().bind_tools(tools, **kwargs)

        # Parallel path also gets the retry mixin (transient errors aren't
        # specific to serial mode) but skips the tool-call-batching override.
        class _RetryingAzure(_RetryingModelMixin, AzureChatOpenAI):
            pass

        # serial -> the override above; parallel -> retrying AzureChatOpenAI
        # (the client batches tool calls per turn, far fewer round-trips).
        cls = _SerialToolCallsAzure if serial_tool_calls else _RetryingAzure
        kwargs = dict(
            azure_endpoint=conn["azure_endpoint"],
            api_key=conn["api_key"],
            api_version=conn["api_version"],
            azure_deployment=conn["azure_deployment"],
            # Back off + retry on transient 429s. The OpenAI SDK honors
            # Retry-After with exponential backoff; without this a single 429
            # (server at capacity / batch concurrency) aborts the patient. The
            # primary 429 lever is run concurrency (RUN_CONCURRENCY); this is
            # the secondary cushion.
            max_retries=12,
        )
        if conn.get("reasoning_effort"):
            # Reasoning models (gpt-5.x) accept reasoning_effort (minimal|low|
            # medium|high) — smaller effort = fewer reasoning tokens (billed as
            # output) = cheaper + faster. They REJECT temperature != 1 ("only the
            # default (1) is supported"), so we omit temperature entirely for them
            # (RUCAM scoring is thus non-deterministic on these models).
            # NOTE: reasoning_effort + function tools requires Azure's /v1/responses
            # API; on chat.completions it 400s. Use omit_temperature (below) to run
            # a reasoning model on chat.completions with default reasoning instead.
            kwargs["reasoning_effort"] = conn["reasoning_effort"]
        elif conn.get("omit_temperature"):
            # Reasoning model on chat.completions: send neither temperature nor
            # reasoning_effort (both 400 on these models with function tools).
            # Uses the model's default reasoning; non-deterministic.
            pass
        else:
            # Non-reasoning models (gpt-4o): pin temperature=0 for determinism.
            kwargs["temperature"] = 0
        return cls(**kwargs)
    from langchain_openai import ChatOpenAI

    class _RetryingChatOpenAI(_RetryingModelMixin, _ReasoningCaptureMixin, ChatOpenAI):
        pass

    kwargs = dict(
        base_url=conn["base_url"],
        api_key=conn["api_key"],
        model=conn["model"],
        temperature=0,
        # See note above — absorbs transient vLLM 429s instead of crashing.
        max_retries=12,
        # Pin the non-streaming path. ChatOpenAI._stream/_astream bypass BOTH
        # mixins: reasoning capture goes through _create_chat_result, which
        # streaming never calls, and the gateway-504 retry in _RetryingModelMixin
        # wraps _generate/_agenerate, which streaming never calls either. Today
        # nothing enables streaming (stream_mode="values" attaches no message
        # handler), but adding "messages" to stream_mode for live token display
        # would silently discard every chain of thought with no error. This
        # turns that documented assumption into an enforced one.
        disable_streaming=True,
    )
    kwargs.update(conn.get("sampling") or {})
    model = _RetryingChatOpenAI(**kwargs)
    window = conn.get("max_input_tokens") or _server_context_window(conn)
    if window:
        # Tell deepagents how big the context actually is. Without this its
        # summarization middleware finds no model profile and falls back to a
        # FIXED 170_000-token trigger — above the window of every server we run
        # (Qwen3.8-27B-FP8: 131_072), so it can never compact preventively. The
        # only path left is its ContextOverflowError fallback, i.e. AFTER vLLM
        # has already 400'd the request; it then offloads the evicted history to
        # /conversation_history/<session>.md, embeds that path in the summary,
        # and the model re-reads that file in a loop and restarts the review
        # until it hits the graph recursion limit. With a profile the middleware
        # switches to fraction-based defaults and compacts at 0.85 * window.
        model.profile = {**(model.profile or {}), "max_input_tokens": int(window)}
    return model


def _server_context_window(conn):
    """Ask an OpenAI-compatible server for the served model's max_model_len.
    vLLM reports it on /v1/models. Returns None if anything at all goes wrong —
    this is a nicety, never a reason to fail a run."""
    import json as _json
    import urllib.request

    try:
        req = urllib.request.Request(
            conn["base_url"].rstrip("/") + "/models",
            headers={"Authorization": f"Bearer {conn.get('api_key') or 'EMPTY'}"})
        with urllib.request.urlopen(req, timeout=5) as r:
            data = _json.loads(r.read())
        for entry in data.get("data") or []:
            if entry.get("id") == conn["model"]:
                return entry.get("max_model_len")
    except Exception:
        return None
    return None
