#!/bin/bash
# Keeps the always-on PHI vLLM relay (serve.slurm) alive. Run from a login-node
# crontab every 30 min; safe to run by hand any time (no-op if a job exists).
P=/N/project/cancer_immu_registry/yji_chart_review_platform/phi_vllm
SELF=$(cd "$(dirname "$0")" && pwd)/serve.slurm
export PATH=/usr/bin:/bin:$PATH
mkdir -p $P/logs $P/sif $P/hf_cache
[ -s $P/api_key ] || { umask 077; head -c 24 /dev/urandom | base64 | tr -d '/+=' > $P/api_key; }
[ -e $P/STOP ] && exit 0
for j in $(squeue -u $USER -h -n phi_vllm_srv -o "%i %r" | awk '$2=="DependencyNeverSatisfied"{print $1}'); do scancel $j; done
# Gap guard, for the main chain AND every side chain (phi_vllm_<tag>): if no
# server of that name is running, any successor still held by a future --begin
# is released now so it at least queues.
for name in $(squeue -u $USER -h -o %j | grep '^phi_vllm_' | sort -u); do
  squeue -u $USER -h -n $name -t RUNNING | grep -q . && continue
  for j in $(squeue -u $USER -h -n $name -t PENDING -o "%i %r" | awk '$2=="BeginTime"{print $1}'); do
    scontrol update JobId=$j StartTime=now && echo "[$(date +%F_%T)] watchdog released $j ($name: no server running)" >> $P/logs/watchdog.log
  done
done
# Held-job guard: a job whose node failed to load the user environment is
# requeued and HELD (priority 0) and never starts on its own (2026-12-02: all
# six server chains silently stalled this way for 5 days). Release it.
for j in $(squeue -u $USER -h -o "%i %j %r" | awk '$2 ~ /^phi_vllm_/ && $3 ~ /held/i {print $1}'); do
  scontrol release $j && echo "[$(date +%F_%T)] watchdog released held job $j" >> $P/logs/watchdog.log
done
squeue -u $USER -h -n phi_vllm_srv | grep -q . && exit 0
case "$(cat $P/preset 2>/dev/null || echo qwen27)" in
  qwen27) SB=(--partition=h100-single,h100-multi --gres=gpu:h100:1 --cpus-per-task=24 --mem=370G) ;;
  *)      SB=(--partition=h100-multi  --gres=gpu:h100:4 --cpus-per-task=64 --mem=0) ;;
esac
J=$(sbatch --parsable "${SB[@]}" "$@" $SELF) && echo "[$(date +%F_%T)] watchdog started $J" >> $P/logs/watchdog.log
