#!/bin/bash
# Always-on PHI-lane vLLM server on Quartz H100 (PHI never leaves IU).
#
# Relay: each job runs up to the 2-day QoS limit. On start it queues its own
# successor, eligible at once (queue waits here are ~1 day; see LEAD below). When the successor's server answers it takes
# over the endpoint (.env PHI_VLLM_BASE_URL + $P/endpoint); the old job sees it
# lost ownership, drains DRAIN seconds for in-flight requests, and exits.
# watchdog.sh (login-node cron) restarts the chain if it ever breaks.
#
#   start : scripts/phi-vllm/watchdog.sh            (or sbatch this file)
#   switch model: echo ds4 > $P/preset  (next relay job picks it up; or scancel to switch now)
#   stop  : touch $P/STOP; scancel -n phi_vllm_srv
#   side server for evaluation (own relay chain, .env untouched, endpoint in $P/endpoint_<tag>):
#     sbatch --export=ALL,SERVE_TAG=ds4,SERVE_PRESET=ds4 -J phi_vllm_ds4 --time=1-00:00:00 \
#            <partition opts> serve.slurm
#     stop: touch $P/STOP_ds4; scancel -n phi_vllm_ds4
#
# Presets: qwen27 (1xH100, h100-single, default) | qwen38 | ds4 (4xH100, h100-multi)
#SBATCH --job-name=phi_vllm_gemma4
#SBATCH --account=r01682
#SBATCH --nodes=1
#SBATCH --time=2-00:00:00
#SBATCH --output=/N/project/cancer_immu_registry/yji_chart_review_platform/phi_vllm/logs/serve_%j.out
set -uo pipefail
P=/N/project/cancer_immu_registry/yji_chart_review_platform/phi_vllm
PLAT=/N/project/cancer_immu_registry/yji_chart_review_platform/chart-review-platform
SELF=$P/gemma4/serve_gemma4.slurm   # copy of scripts/phi-vllm/serve.slurm with the gemma4 preset (2026-11-15); the original is left untouched because running jobs read it
# Successor timing. Measured h100-single queue waits on this account are ~24-28 h
# (sacct 2026-10-08..15: every relay/side successor queued 6 h before walltime
# waited a full day and the lane had no server for ~20 h). So the successor is
# queued the moment this job starts, eligible immediately (LEAD >= walltime =>
# no --begin): it accrues queue age for the whole walltime, and if it lands
# early the handover below just happens early. Set SUCCESSOR_LEAD (seconds
# before walltime end) only to deliberately delay it. (Not LEAD: side-server jobs
# inherit LEAD=21600 through --export from the generation before this change,
# and 12270354/12270356 re-imposed a --begin on their successors that way.)
LEAD=${SUCCESSOR_LEAD:-}
DRAIN=${DRAIN:-10800}   # after handover keep serving 3 h: a batch reads the endpoint once at launch
TAG=${SERVE_TAG:-}
PRESET=${SERVE_PRESET:-$(cat $P/preset 2>/dev/null || echo qwen27)}
EPF=$P/endpoint${TAG:+_$TAG}
PORT=$(( 30000 + SLURM_JOB_ID % 10000 ))
EP="http://$(hostname):$PORT/v1"
KEY=$(cat $P/api_key)   # created by watchdog.sh, mode 600
module load apptainer
export APPTAINERENV_HF_HOME=/hf APPTAINERENV_HF_HUB_OFFLINE=1

case "$PRESET" in
  qwen27) MODEL=Qwen/Qwen3.8-27B-FP8; SIF=$P/sif/vllm-v0.31.0.sif
          SB=(--partition=h100-single --gres=gpu:h100:1 --cpus-per-task=24 --mem=370G)
          ARGS=(--tensor-parallel-size 1 --gpu-memory-utilization 0.92 --max-model-len 131072
                --max-num-seqs 8 --enable-prefix-caching --tool-call-parser qwen3_coder --reasoning-parser qwen3) ;;
  qwen38) MODEL=Qwen/Qwen3.8-Flash-Next-FP8; SIF=$P/sif/vllm-v0.31.0.sif
          SB=(--partition=h100-multi --gres=gpu:h100:4 --cpus-per-task=64 --mem=0)
          export APPTAINERENV_VLLM_PLE_CPU_OFFLOAD=1
          ARGS=(--tensor-parallel-size 4 --moe-backend triton --gpu-memory-utilization 0.85 --max-model-len 262144
                --max-num-seqs 16 --enable-prefix-caching --no-enable-flashinfer-autotune
                --tool-call-parser qwen3_coder --reasoning-parser qwen3) ;;
  ds4)    MODEL=deepseek-ai/DeepSeek-V4-Flash-0731; SIF=$P/sif/vllm-v0.26.0.sif   # H100: vLLM 0.26.0 only (vllm#52065)
          SB=(--partition=h100-multi --gres=gpu:h100:4 --cpus-per-task=64 --mem=0)
          ARGS=(--tensor-parallel-size 4 --trust-remote-code --kv-cache-dtype fp8 --block-size 256
                --gpu-memory-utilization 0.85 --max-model-len 262144 --max-num-seqs 16
                --tokenizer-mode deepseek_v4 --tool-call-parser deepseek_v4 --reasoning-parser deepseek_v4) ;;
  gemma4) MODEL=RedHatAI/gemma-4-31B-it-FP8-dynamic; SIF=$P/sif/vllm-v0.31.0.sif   # second agent, 2026-11-15; thinking on by default; tool template from vLLM v0.31.0 examples
          SB=(--partition=h100-single --gres=gpu:h100:1 --cpus-per-task=24 --mem=370G)
          ARGS=(--tensor-parallel-size 1 --gpu-memory-utilization 0.92 --max-model-len 131072
                --max-num-seqs 8 --enable-prefix-caching --tool-call-parser gemma4 --reasoning-parser gemma4
                --chat-template /gemma4/tool_chat_template_gemma4.jinja --default-chat-template-kwargs '{"enable_thinking": true}') ;;
  *) echo "unknown preset '$PRESET'"; exit 1 ;;
esac

# --- GPU preflight: a node whose GPUs need a reset (seen on g26/g27 after the
# 2026-10-11 driver update: nvidia-smi lists them, cuInit returns 100) would
# kill vLLM at engine start. Resubmit excluding this node instead.
CUCHK='import ctypes,sys;l=ctypes.CDLL("libcuda.so.1");n=ctypes.c_int();sys.exit(l.cuInit(0) or l.cuDeviceGetCount(ctypes.byref(n)) or n.value<1)'
if ! apptainer exec --nv --cleanenv $SIF python3 -c "$CUCHK" 2>/dev/null; then
  BAD=$(hostname -s); EXCLUDE=${EXCLUDE:+$EXCLUDE,}$BAD
  echo "[$(date +%F_%T)] GPU preflight failed on $BAD; resubmitting with --exclude=$EXCLUDE"
  XP=ALL,EXCLUDE=$EXCLUDE; [ -n "$TAG" ] && XP=$XP,SERVE_TAG=$TAG,SERVE_PRESET=$PRESET${LEAD:+,SUCCESSOR_LEAD=$LEAD}
  sbatch --parsable "${SB[@]}" -J $SLURM_JOB_NAME --time=$(squeue -h -j $SLURM_JOB_ID -o %l) \
         --exclude=$EXCLUDE --export=$XP $SELF
  exit 1
fi

# --- landed too early? give the GPU back and come back later ---
# With the successor eligible from job start, a FAST queue (1-2 h on
# 2026-10-16) made every landing hand over at once: the incumbent drained and
# exited, the newcomer queued its own successor, and that landed an hour later —
# a new 2-day job every ~2 h and 2-3 H100s busy serving one endpoint. So: if the
# chain's current owner is still RUNNING with more than EARLY seconds left,
# this job re-queues itself for (owner end - EARLY) and exits before loading
# the model. EARLY defaults to half the walltime (main 24 h, side 12 h) — the
# window in which a ~1-day queue wait still lands before the owner dies.
WALL_S=$(( $(date -d "$(squeue -h -j $SLURM_JOB_ID -o %e)" +%s) - $(date +%s) ))
EARLY=${EARLY:-$(( WALL_S / 2 ))}
OWNER=$(cut -d' ' -f1 $EPF 2>/dev/null || true)
if [ -n "$OWNER" ] && [ "$OWNER" != "$SLURM_JOB_ID" ] && [ "$(squeue -h -j $OWNER -o %T 2>/dev/null)" = "RUNNING" ]; then
  OEND=$(date -d "$(squeue -h -j $OWNER -o %e)" +%s)
  if [ $(( OEND - $(date +%s) )) -gt $EARLY ]; then
    BEGIN=$(date -d "@$(( OEND - EARLY ))" +%Y-%m-%dT%H:%M:%S)
    if ! squeue -u $USER -h -n $SLURM_JOB_NAME -t PENDING | grep -q .; then
      XP=ALL${EXCLUDE:+,EXCLUDE=$EXCLUDE}; [ -n "$TAG" ] && XP=$XP,SERVE_TAG=$TAG,SERVE_PRESET=$PRESET${LEAD:+,SUCCESSOR_LEAD=$LEAD}
      NEXT=$(sbatch --parsable "${SB[@]}" -J $SLURM_JOB_NAME --time=$(squeue -h -j $SLURM_JOB_ID -o %l) \
             ${EXCLUDE:+--exclude=$EXCLUDE} --export=$XP --begin=$BEGIN $SELF)
      echo "[$(date +%F_%T)] landed early: owner $OWNER has $(( (OEND - $(date +%s))/3600 ))h left; re-queued as $NEXT for $BEGIN"
    else
      echo "[$(date +%F_%T)] landed early: owner $OWNER still serving and a successor is already pending; exiting"
    fi
    exit 0
  fi
fi

# --- queue the successor (unless stopped or one is already queued) ---
# Side servers relay too: same job name, tag, preset, walltime and LEAD; the
# main relay re-reads $P/preset so it is not pinned.
if [ ! -e $P/STOP${TAG:+_$TAG} ]; then
  END=$(squeue -h -j $SLURM_JOB_ID -o %e)
  BEGINOPT=(); BEGIN=now
  if [ -n "$LEAD" ]; then
    BEGIN=$(date -d "@$(( $(date -d "$END" +%s) - LEAD ))" +%Y-%m-%dT%H:%M:%S)
    [ "$(date -d "$BEGIN" +%s)" -gt "$(date +%s)" ] && BEGINOPT=(--begin=$BEGIN) || BEGIN=now
  fi
  if ! squeue -u $USER -h -n $SLURM_JOB_NAME -t PENDING | grep -q .; then
    XP=ALL${EXCLUDE:+,EXCLUDE=$EXCLUDE}; [ -n "$TAG" ] && XP=$XP,SERVE_TAG=$TAG,SERVE_PRESET=$PRESET${LEAD:+,SUCCESSOR_LEAD=$LEAD}
    NEXT=$(sbatch --parsable "${SB[@]}" -J $SLURM_JOB_NAME --time=$(squeue -h -j $SLURM_JOB_ID -o %l) \
           ${EXCLUDE:+--exclude=$EXCLUDE} --export=$XP "${BEGINOPT[@]}" $SELF) && echo "[$(date +%F_%T)] successor $NEXT queued, begin $BEGIN"
  fi
fi

# --- endpoint ownership (flock: two relay jobs can overlap) ---
own()     { ( flock 9; echo "$SLURM_JOB_ID $EP" > $EPF
              [ -n "$TAG" ] || sed -i "s#^PHI_VLLM_BASE_URL=.*#PHI_VLLM_BASE_URL=$EP#; s#^PHI_VLLM_API_KEY=.*#PHI_VLLM_API_KEY=$KEY#" $PLAT/.env
            ) 9>$P/.lock; }
release() { ( flock 9; if [ "$(cut -d' ' -f1 $EPF 2>/dev/null)" = "$SLURM_JOB_ID" ]; then
                rm -f $EPF; [ -n "$TAG" ] || sed -i "s#^PHI_VLLM_BASE_URL=.*#PHI_VLLM_BASE_URL=#" $PLAT/.env; fi
            ) 9>$P/.lock; }

echo "[$(date +%F_%T)] $PRESET: $MODEL on $EP"
apptainer exec --nv --cleanenv --bind $P/hf_cache:/hf --bind $P/gemma4:/gemma4 $SIF \
  vllm serve $MODEL --served-model-name phi-model --host 0.0.0.0 --port $PORT \
  --api-key "$KEY" --enable-auto-tool-choice "${ARGS[@]}" &
VPID=$!
trap 'release; kill $VPID 2>/dev/null; wait $VPID 2>/dev/null' EXIT

up() { curl -s -m5 -H "Authorization: Bearer $KEY" "$EP/models" | grep -q phi-model; }
for i in $(seq 1 360); do up && break; kill -0 $VPID 2>/dev/null || { echo "vLLM died"; exit 1; }; sleep 10; done
up || { echo "vLLM not up after 1h"; exit 1; }
own; echo "[$(date +%F_%T)] UP — endpoint owned"

# --- serve; hand over when a successor takes the endpoint ---
while kill -0 $VPID 2>/dev/null; do
  if [ "$(cut -d' ' -f1 $EPF 2>/dev/null)" != "$SLURM_JOB_ID" ]; then
    echo "[$(date +%F_%T)] handed over to $(cat $EPF 2>/dev/null); draining ${DRAIN}s"
    sleep $DRAIN; exit 0
  fi
  sleep 60
done
echo "[$(date +%F_%T)] vLLM exited"; exit 1
