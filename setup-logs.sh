#!/usr/bin/env bash
# CAGIS.ai — bound log disk usage on a small server. Caps the systemd journal (the API/web run as systemd
# services, so their stdout goes to journald — uncapped it can grow to gigabytes), installs a logrotate
# rule for the ./start.sh nohup logs (.run/*.log), and reclaims space right now. Idempotent. Needs root.
#
#   sudo ./setup-logs.sh                    # cap journal at 200M, rotate .run logs (keep 14, compressed)
#   sudo ./setup-logs.sh --journal-max=500M
#   ./setup-logs.sh --dry-run
#
# nginx (/var/log/nginx) and certbot already ship their own logrotate rules — left untouched.

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/scripts/stack-lib.sh"   # say/ok/warn/die/need + ROOT + RUN_DIR

JOURNAL_MAX="200M"; ROTATE=14; DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --journal-max=*) JOURNAL_MAX="${arg#*=}" ;;
    --keep=*) ROTATE="${arg#*=}" ;;
    --dry-run) DRY_RUN=1 ;;
    -h|--help) grep '^# ' "$0" | sed 's/^# //'; exit 0 ;;
    *) die "unknown option: $arg (try --help)" ;;
  esac
done
[ "$DRY_RUN" = 1 ] || [ "$(id -u)" -eq 0 ] || { need sudo || die "run as root (or --dry-run to preview)."; }
SUDO=""; [ "$DRY_RUN" = 0 ] && [ "$(id -u)" -ne 0 ] && SUDO="sudo"
run() { if [ "$DRY_RUN" = 1 ]; then printf '  %s$ %s%s\n' "$c_d" "$*" "$c_0"; else eval "$@"; fi; }
# Write file contents (as root) — prints the target under --dry-run.
write_file() { local path="$1"; if [ "$DRY_RUN" = 1 ]; then printf '  %s(write %s)%s\n' "$c_d" "$path" "$c_0"; cat >/dev/null; else $SUDO tee "$path" >/dev/null; fi; }

DRYLABEL=""; [ "$DRY_RUN" = 1 ] && DRYLABEL="  ·  DRY-RUN"
say "CAGIS log/disk setup  ·  journal cap $JOURNAL_MAX · .run rotation keep $ROTATE$DRYLABEL"

# 1) Cap the systemd journal (biggest disk risk for the systemd deploy) --------------------------------
if need systemctl; then
  say "Capping the systemd journal at $JOURNAL_MAX"
  run "$SUDO mkdir -p /etc/systemd/journald.conf.d"
  write_file /etc/systemd/journald.conf.d/cagis.conf <<EOF
# CAGIS — bound the persistent journal so it can't fill a small disk. Managed by setup-logs.sh.
[Journal]
SystemMaxUse=$JOURNAL_MAX
SystemKeepFree=200M
MaxRetentionSec=1month
EOF
  run "$SUDO systemctl restart systemd-journald"
  run "$SUDO journalctl --vacuum-size=$JOURNAL_MAX"    # reclaim now
  ok "journal capped + vacuumed"
else
  warn "no systemd here — skipping the journald cap (nothing to do on non-systemd hosts)"
fi

# 2) logrotate for the ./start.sh nohup logs (.run/*.log) ----------------------------------------------
# copytruncate because node holds the file open (nohup) — rotate in place without signaling the process.
say "Installing logrotate rule for $RUN_DIR/*.log"
write_file /etc/logrotate.d/cagis <<EOF
# CAGIS ./start.sh background logs. Managed by setup-logs.sh. (systemd services log to journald instead.)
$RUN_DIR/*.log {
    daily
    rotate $ROTATE
    compress
    delaycompress
    missingok
    notifempty
    copytruncate
}
EOF
[ "$DRY_RUN" = 1 ] || run "$SUDO logrotate --debug /etc/logrotate.d/cagis >/dev/null 2>&1 || true"   # validate syntax
ok "logrotate rule installed"

# 3) show where the disk stands ------------------------------------------------------------------------
if [ "$DRY_RUN" = 0 ]; then
  say "Disk after cleanup"
  df -h / | sed 's/^/  /'
  need journalctl && printf '  journal now: %s\n' "$(journalctl --disk-usage 2>/dev/null | sed 's/.*take up //')"
fi

printf '\n%s✓ log/disk limits set%s\n' "$c_g" "$c_0"
printf '  journal: %s (SystemMaxUse) · .run/*.log: keep %s compressed · nginx/certbot: their own rules\n' "$JOURNAL_MAX" "$ROTATE"
printf '  Inspect anytime:  %sjournalctl --disk-usage%s ·  %sdu -sh %s%s ·  %sdf -h /%s\n' "$c_b" "$c_0" "$c_b" "$RUN_DIR" "$c_0" "$c_b" "$c_0"
