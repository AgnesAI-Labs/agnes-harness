#!/usr/bin/env bash
# Install Ubuntu packages on a hosted Linux runner: bash tools/ci/apt-install.sh <package>...
#
# Some ubuntu-latest machines boot with an empty /etc/apt/sources.list.d/ubuntu.sources
# (actions/runner-images#15501). apt then sees only packages.microsoft.com, and every Ubuntu
# package fails with "has no installation candidate" (exit 100). When no Ubuntu archive is
# configured, write the standard entry back before installing; a healthy runner is untouched.
set -euo pipefail

apt_dir=${AGNES_APT_DIR:-/etc/apt}
os_release=${AGNES_OS_RELEASE:-/etc/os-release}
sudo=sudo
[ "$(id -u)" = 0 ] && sudo=

if ! grep -rqsE '^[[:space:]]*(URIs:|deb[[:space:]]).*(ubuntu\.com|apt-mirrors\.txt)' \
  "$apt_dir/sources.list" "$apt_dir/sources.list.d"; then
  codename=$(. "$os_release" && echo "$VERSION_CODENAME")
  case "$(dpkg --print-architecture)" in
    amd64 | i386) archive=http://archive.ubuntu.com/ubuntu/ security=http://security.ubuntu.com/ubuntu/ ;;
    *) archive=http://ports.ubuntu.com/ubuntu-ports/ security=http://ports.ubuntu.com/ubuntu-ports/ ;;
  esac
  # Hosted runners list their regional mirrors here; prefer them over the global archive.
  [ -s "$apt_dir/apt-mirrors.txt" ] && archive="mirror+file:$apt_dir/apt-mirrors.txt"
  keyring=/usr/share/keyrings/ubuntu-archive-keyring.gpg
  stanza() {
    printf 'Types: deb\nURIs: %s\nSuites: %s\nComponents: main restricted universe multiverse\n' "$1" "$2"
    [ ! -f "$keyring" ] || printf 'Signed-By: %s\n' "$keyring"
  }
  echo "apt-install: no Ubuntu archive in apt sources; restoring $apt_dir/sources.list.d/ubuntu.sources" >&2
  {
    stanza "$archive" "$codename $codename-updates $codename-backports"
    echo
    stanza "$security" "$codename-security"
  } | $sudo tee "$apt_dir/sources.list.d/ubuntu.sources" >/dev/null
fi

$sudo apt-get update
$sudo apt-get install -y "$@"
