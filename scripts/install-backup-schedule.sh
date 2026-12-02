#!/usr/bin/env bash
# Nightly production backups on this Windows computer, free, with no cloud
# service: a Windows scheduled task runs scripts/backup-db.sh inside WSL at
# 02:00 every night (and at the next start-up if the computer was off).
#
#   npm run backup:schedule            install or update the task
#   npm run backup:schedule -- remove  remove it
#
# Backups go to ~/abutwins-backups (the newest 60 kept), encrypted when
# BACKUP_PASSPHRASE is set in ~/.abutwins/release.env, and each night's result
# is appended to ~/abutwins-backups/backup.log. A backup that fails its check
# is not kept, and the log says so.
set -euo pipefail
TASK="AbuTwins nightly backup"
SCHTASKS=/mnt/c/Windows/System32/schtasks.exe
[ -x "$SCHTASKS" ] || { echo "This needs Windows (WSL). On a Linux server, use cron: see docs/RELEASE-PLAYBOOK.md."; exit 1; }

if [ "${1:-}" = "remove" ]; then
  "$SCHTASKS" /Delete /TN "$TASK" /F
  exit 0
fi

REPO="$(cd "$(dirname "$0")/.." && pwd)"
DISTRO="${WSL_DISTRO_NAME:-Ubuntu}"
RUNNER="$HOME/.abutwins/nightly-backup.sh"
mkdir -p "$HOME/.abutwins"
chmod 700 "$HOME/.abutwins"
cat > "$RUNNER" <<RUN
#!/usr/bin/env bash
set -a; . "\$HOME/.abutwins/release.env"; set +a
cd "$REPO"
if KEEP=60 bash scripts/backup-db.sh "\$SCHEMA_GUARD_URL" "\$HOME/abutwins-backups" nightly >> "\$HOME/abutwins-backups/backup.log" 2>&1; then
  echo "\$(date -u +%FT%TZ) OK" >> "\$HOME/abutwins-backups/backup.log"
else
  echo "\$(date -u +%FT%TZ) FAILED, see above" >> "\$HOME/abutwins-backups/backup.log"
fi
RUN
chmod 700 "$RUNNER"

"$SCHTASKS" /Create /F /TN "$TASK" /SC DAILY /ST 02:00 \
  /TR "wsl.exe -d $DISTRO -e bash -lc '$RUNNER'"
# schtasks cannot set these itself: run at the next start-up if 02:00 was
# missed, run on battery, and wake the computer from sleep to do it.
(cd /mnt/c && /mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe -NoProfile -Command "
  \$s = (Get-ScheduledTask -TaskName '$TASK').Settings
  \$s.StartWhenAvailable = \$true; \$s.DisallowStartIfOnBatteries = \$false
  \$s.StopIfGoingOnBatteries = \$false; \$s.WakeToRun = \$true
  Set-ScheduledTask -TaskName '$TASK' -Settings \$s | Out-Null")
echo "Installed: \"$TASK\" runs every night at 02:00. Results: ~/abutwins-backups/backup.log"
