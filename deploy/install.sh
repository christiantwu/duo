#!/usr/bin/env bash
# Install the committed code into ~/srv/todo and (re)start the user services. Safe to run again.
#
# The service never runs from the working copy. A checkout is where code is edited, by you or by
# an agent, so what runs as a service is a separate copy installed from a commit you have read:
# look at `git log` and the diff since DEPLOYED_COMMIT first, then run this.
#
# Settings for this machine (time zone, public address, ports) go in ~/.config/todo/todo.env;
# see deploy/todo.env.example. NODE_BIN can name the directory holding a particular Node 24, for
# a version manager whose node is not on the PATH systemd will use.
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
dest="$HOME/srv/todo"
nodebin="${NODE_BIN:-$(dirname "$(command -v node || true)")}"
node="$nodebin/node"
if [ ! -x "$node" ]; then echo "No node found. Install Node 24, or set NODE_BIN to the directory holding it." >&2; exit 1; fi
major="$("$node" -p 'process.versions.node.split(".")[0]')"
if [ "$major" -lt 24 ]; then echo "Node $major found at $node, but this needs Node 24 or newer." >&2; exit 1; fi
commit="$(git -C "$repo" rev-parse HEAD)"
if [ -n "$(git -C "$repo" status --porcelain)" ]; then
  echo "Note: uncommitted changes in $repo are not deployed. Deploying commit ${commit:0:7} only." >&2
fi

mkdir -p "$HOME/srv"
stage="$(mktemp -d "$HOME/srv/.todo-stage-XXXXXX")"
trap 'rm -rf "$stage"' EXIT
git -C "$repo" archive "$commit" src public deploy package.json package-lock.json | tar -x -C "$stage"
# The Android app is built and signed on this machine and is not in the repository, so copy it
# across if it has been built; without it the widget page simply has nothing to download.
if [ -n "$(ls -A "$repo/public/downloads" 2>/dev/null)" ]; then
  mkdir -p "$stage/public/downloads" && cp "$repo"/public/downloads/* "$stage/public/downloads/"
fi
(cd "$stage" && PATH="$nodebin:$PATH" npm ci --omit=dev --ignore-scripts --no-audit --no-fund >/dev/null)
echo "$commit" > "$stage/DEPLOYED_COMMIT"
(cd "$stage" && find src public deploy package.json package-lock.json -type f -print0 | sort -z | xargs -0 sha256sum > installed.sha256)
chmod -R go-rwx "$stage"
rm -rf "$dest.previous"
if [ -d "$dest" ]; then mv "$dest" "$dest.previous"; fi
mv "$stage" "$dest"
trap - EXIT

mkdir -p ~/.config/systemd/user
cp "$dest"/deploy/todo-backup.timer "$dest"/deploy/todo-digest.timer ~/.config/systemd/user/
# The units name Node by its full path, because systemd does not search your shell's PATH.
for unit in todo.service todo-backup.service todo-digest.service; do
  sed "s|@NODE@|$node|" "$dest/deploy/$unit" > ~/.config/systemd/user/"$unit"
done
systemctl --user daemon-reload
systemctl --user enable todo.service todo-backup.timer todo-digest.timer >/dev/null 2>&1
systemctl --user restart todo.service
systemctl --user start todo-backup.timer todo-digest.timer
# Optional: publish it on a Tailscale tailnet, which is how the author reaches it from a phone.
# Set TODO_TAILSCALE=1 in ~/.config/todo/todo.env to have this done for you. Any other way of
# reaching the server works too (a VPN, a reverse proxy, plain LAN); the app does not care.
# Keep it private whichever way you choose: there is no sign-in, so anyone who can open the
# address can read and change your list. Never `tailscale funnel` it onto the public internet.
if [ "${TODO_TAILSCALE:-}" = 1 ] || grep -qs '^TODO_TAILSCALE=1' "$HOME/.config/todo/todo.env"; then
  tailscale serve --bg --https=8790 http://127.0.0.1:8790 >/dev/null
  tailscale serve --bg --https=8791 http://127.0.0.1:8791 >/dev/null
  # Plain http on the standard port, so "<machine>/todo" typed in a browser reaches the shortcut.
  tailscale serve --bg --http=80 http://127.0.0.1:8789 >/dev/null
fi
echo "Deployed ${commit:0:7} to $dest"
