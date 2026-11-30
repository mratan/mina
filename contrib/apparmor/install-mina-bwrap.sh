#!/usr/bin/env bash
# Install or remove the outer-layer bubblewrap of a sandboxed Mina on Ubuntu (docs/sandbox.md#ubuntu-apparmor).
#   sudo bash contrib/apparmor/install-mina-bwrap.sh install   # copy bwrap, load the profile, test nesting
#   sudo bash contrib/apparmor/install-mina-bwrap.sh remove    # unload the profile, delete both files
#   sudo bash contrib/apparmor/install-mina-bwrap.sh status
# The copy is root-owned, mode 0750, group = the invoking user's primary group: only that user can run it.
# Rerun install after a bubblewrap package update (Mina warns when the versions differ).
set -euo pipefail
[[ $EUID == 0 ]] || { echo 'Run with sudo.' >&2; exit 2; }
[[ $# == 1 && ( $1 == install || $1 == remove || $1 == status ) ]] || { echo "Usage: sudo bash $0 install|remove|status" >&2; exit 2; }
user=${SUDO_USER:-}
[[ -n $user && $user != root ]] || { echo 'Run through sudo from the user who runs Mina (SUDO_USER is unset or root).' >&2; exit 2; }
group=$(id -gn "$user")
here=$(cd -- "$(dirname -- "$0")" && pwd)
src_profile=$here/mina-bwrap
bin=/usr/local/bin/mina-bwrap
profile=/etc/apparmor.d/mina-bwrap
bwrap=/usr/bin/bwrap
export PATH=/usr/sbin:/usr/bin:/sbin:/bin

probe() {   # as the user: bubblewrap inside the outer copy, with the inner workers' namespace flags
  local base=(--ro-bind / / --dev /dev --proc /proc --tmpfs /tmp)
  sudo -u "$user" -- "$bin" "${base[@]}" --die-with-parent -- "$bwrap" --unshare-user --disable-userns --unshare-pid \
    --unshare-ipc --unshare-uts --unshare-net --cap-drop ALL --new-session --die-with-parent "${base[@]}" -- /bin/true
}

label() {   # the AppArmor label and capabilities of a command in an inner worker
  local base=(--ro-bind / / --dev /dev --proc /proc --tmpfs /tmp)
  echo -n "$1"
  sudo -u "$user" -- "$bin" "${base[@]}" --die-with-parent -- "$bwrap" --unshare-user --disable-userns --unshare-pid \
    --unshare-ipc --unshare-uts --unshare-net --cap-drop ALL --new-session --die-with-parent "${base[@]}" -- \
    /bin/sh -c 'cat /proc/self/attr/current; echo; grep CapEff /proc/self/status' || echo '(probe failed)'
}

case $1 in
  status)
    ls -l "$bin" "$profile" 2>&1 || true
    if grep -q '^mina-bwrap ' /sys/kernel/security/apparmor/profiles; then echo 'profile loaded'; else echo 'profile not loaded'; fi
    if [[ -x $bin ]]; then
      echo "outer $("$bin" --version), inner $("$bwrap" --version)"
      if probe; then echo 'nesting ok'; else echo 'nesting FAILED'; fi
      label "inner worker AppArmor label: "
    fi
    ;;
  install)
    [[ -x $bwrap ]] || { echo "$bwrap not found" >&2; exit 1; }
    install -o root -g root -m 0644 "$src_profile" "$profile"
    apparmor_parser -r -W "$profile"
    tmp=$(mktemp /usr/local/bin/.mina-bwrap.XXXXXX)
    install -o root -g "$group" -m 0750 "$bwrap" "$tmp"
    mv -f -- "$tmp" "$bin"
    cmp -s "$bwrap" "$bin" || { echo 'copy differs from /usr/bin/bwrap' >&2; exit 1; }
    if probe; then
      echo "Installed: $bin (root:$group 0750, $("$bin" --version)), profile $profile loaded; nesting works for $user."
      label "inner worker AppArmor label: "
    else
      echo 'Installed, but bubblewrap still cannot start inside the outer layer. See: journalctl -k | grep apparmor | tail' >&2
      exit 1
    fi
    ;;
  remove)
    if [[ -e $profile ]]; then apparmor_parser -R "$profile" 2>/dev/null || true; rm -f -- "$profile"; fi
    rm -f -- "$bin"
    [[ ! -e $bin && ! -e $profile ]]
    echo "Removed $bin and $profile; a sandboxed Mina falls back to $bwrap (and refuses to start where nesting is blocked)."
    ;;
esac
