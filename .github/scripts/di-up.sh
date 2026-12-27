#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077

case ${1:-start} in
  start|update|status|stop|logs) ;;
  -h|--help)
    printf 'Uso: bash .github/scripts/di-up.sh [start|update|status|stop|logs]\n'
    exit 0 ;;
  *) printf 'bloqueado: comando no admitido\n' >&2; exit 1 ;;
esac
if [[ $# -gt 1 || ! -r /proc/stat ]] || ! command -v node >/dev/null; then
  printf 'bloqueado: se requiere Linux y Node compatible con package.json\n' >&2
  exit 1
fi

unset NODE_OPTIONS NODE_PATH
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
exec node "$root/di-up.mjs" "${1:-start}"
