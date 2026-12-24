#!/bin/bash
# Lung-cancer molecular-testing pilot on the on-prem PHI vLLM lane.
# Mirrors pilot.slurm (which is LCN-specific) but drives the lung task.
#
# The model is served by serve.slurm on a GPU node; this runs the batch driver
# on a CPU node and talks to that endpoint. Nothing leaves the cluster.
#
# Usage:
#   sbatch --export=ALL,PHI_EP_FILE=<...>/phi_vllm/endpoint_lung \
#          scripts/phi-vllm/pilot_lung.slurm patient_real_cancer_02 [...]
#
# Optional env: PHI_VLLM_SAMPLING=<json>; CHART_REVIEW_GUIDELINES_ROOT=<alt skills root>.
#SBATCH --job-name=phi_pilot_lung
#SBATCH --account=r01682
#SBATCH --partition=general
#SBATCH --time=1-00:00:00
#SBATCH --cpus-per-task=4
#SBATCH --mem=32G
#SBATCH --output=/N/scratch/yj38/phi_vllm/logs/pilot_lung_%j.out
set -euo pipefail
cd /N/project/cancer_immu_registry/yji_chart_review_platform/chart-review-platform

if [ -n "${PHI_EP_FILE:-}" ]; then
  EP=$(cut -d' ' -f2 "$PHI_EP_FILE"); export PHI_VLLM_BASE_URL=$EP
else
  EP=$(grep '^PHI_VLLM_BASE_URL=' .env | cut -d= -f2-)
fi
[ -n "$EP" ] || { echo "FATAL: PHI_VLLM_BASE_URL empty — start serve.slurm first"; exit 1; }

# An endpoint that is not a Quartz compute node would mean PHI leaving the
# cluster, so refuse rather than fall back to anything hosted.
case "$EP" in http://g*|http://c*) ;; *) echo "FATAL: PHI endpoint $EP is not a Quartz node"; exit 1;; esac

KEY=$(grep '^PHI_VLLM_API_KEY=' .env | cut -d= -f2-)
curl -s -m 10 -H "Authorization: Bearer $KEY" "$EP/models" | grep -q phi-model \
  || { echo "FATAL: $EP not answering"; exit 1; }

module load nodejs/25.2.1
echo "[pilot-lung] endpoint $EP sampling=${PHI_VLLM_SAMPLING:-default}"
echo "[pilot-lung] patients: $*"
node_modules/.bin/tsx scripts/lung-realtest/run.ts "$@"
