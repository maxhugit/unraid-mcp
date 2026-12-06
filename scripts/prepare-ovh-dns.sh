#!/usr/bin/env bash
# Prepare persistent configuration only. Never contacts OVH or restarts Docker.
set -euo pipefail
umask 077

appdata=${1:-/mnt/user/appdata/unraid-mcp}
template=${2:-/boot/config/plugins/dockerMan/templates-user/my-unraid-mcp.xml}
if [[ $# -gt 2 || ! $appdata =~ ^/[a-zA-Z0-9_./-]+$ || ! $template =~ ^/[a-zA-Z0-9_./-]+$ ]]; then
  printf 'Usage: %s [absolute-appdata-directory] [absolute-DockerMan-template]\n' "$0" >&2
  exit 1
fi
if [[ $EUID -ne 0 ]]; then
  printf 'Run this preparation as root on Unraid.\n' >&2
  exit 1
fi
env_file=$appdata/backend.env
secret_file=$appdata/ovh_client_secret
if [[ ! -f $env_file || -L $env_file || ! -f $template || -L $template || -L $appdata ]]; then
  printf 'Expected existing regular backend.env and DockerMan template files.\n' >&2
  exit 1
fi
if [[ -L $secret_file || ( -e $secret_file && ! -f $secret_file ) ]]; then
  printf 'Refusing a secret path that is not a regular file.\n' >&2
  exit 1
fi
if [[ $(grep -c '</Container>' "$template") -ne 1 ]]; then
  printf 'Unexpected DockerMan template structure.\n' >&2
  exit 1
fi
if grep 'Target="/run/secrets/ovh_client_secret"' "$template" | grep -qv '</Config>'; then
  printf 'The existing OVH Path entry must fit on one XML line.\n' >&2
  exit 1
fi

env_tmp=$(mktemp "$appdata/.ovh-env.XXXXXXXX")
template_tmp=$(mktemp "${template}.tmp.XXXXXXXX")
cleanup() { rm -f -- "$env_tmp" "$template_tmp"; }
trap cleanup EXIT

# Preserve existing OVH configuration on subsequent runs, including enablement.
cp -- "$env_file" "$env_tmp"
for setting in \
  'OVH_DNS_ENABLED=false' \
  'OVH_DNS_ALLOW_WRITES=false' \
  'OVH_CLIENT_ID=' \
  'OVH_CLIENT_SECRET_FILE=/run/secrets/ovh_client_secret'; do
  key=${setting%%=*}
  if ! grep -q "^${key}=" "$env_tmp"; then
    printf '\n%s\n' "$setting" >> "$env_tmp"
  fi
done

entry="  <Config Name=\"Secret client OVHcloud (optionnel)\" Target=\"/run/secrets/ovh_client_secret\" Default=\"$secret_file\" Mode=\"ro\" Description=\"Fichier secret local, propriétaire 65532:65532 et mode 400.\" Type=\"Path\" Display=\"always\" Required=\"false\" Mask=\"false\">$secret_file</Config>"
awk -v entry="$entry" '
  /Target="\/run\/secrets\/ovh_client_secret"/ { next }
  /<\/Container>/ { print entry }
  { print }
' "$template" > "$template_tmp"

# Backups stay private on Unraid; they can contain the existing Unraid API key.
env_backup=$(mktemp "$appdata/backend.env.bak.XXXXXXXX")
template_backup=$(mktemp "${template}.bak.XXXXXXXX")
cp -- "$env_file" "$env_backup"
cp -- "$template" "$template_backup"
chmod 600 "$env_backup" "$template_backup" "$env_tmp" "$template_tmp"

if [[ ! -e $secret_file ]]; then
  (set -o noclobber; : > "$secret_file")
fi
chown 65532:65532 "$secret_file"
chmod 400 "$secret_file"
mv -- "$env_tmp" "$env_file"
mv -- "$template_tmp" "$template"
printf 'Prepared persistent parameters: %s\nSecret file: %s\n' "$env_file" "$secret_file"
printf 'Existing values were preserved. New OVH configuration defaults to disabled and read-only.\n'
printf 'No container was restarted and no DNS request was sent.\n'
