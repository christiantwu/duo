#!/usr/bin/env bash
# Build the widget app and put the installable file where the todo server offers it for download.
#
#   android/build.sh           build against the real list
#   android/build.sh --demo    build a copy that talks to the sample list (for testing in an emulator)
#
# Needs the tools in ~/.local/opt (Java 17, Gradle) and ~/Android/Sdk. The signing key is in
# ~/.config/todo and is never part of the repository; without it the build is signed with a
# throwaway debug key and will not install over an earlier copy.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
export JAVA_HOME="$(ls -d "$HOME"/.local/opt/jdk-17* | tail -1)"
export ANDROID_HOME="$HOME/Android/Sdk"
export PATH="$JAVA_HOME/bin:$(ls -d "$HOME"/.local/opt/gradle-* | tail -1)/bin:$PATH"
cd "$here"
if [ "${1:-}" = "--demo" ]; then
  gradle -q --console=plain assembleRelease -PtodoUrl="${TODO_URL:?set TODO_URL to the address of your list}/demo"
  cp app/build/outputs/apk/release/app-release.apk /tmp/todo-widget-demo.apk
  echo "Built /tmp/todo-widget-demo.apk (talks to the sample list)"
else
  gradle -q --console=plain testReleaseUnitTest assembleRelease -PtodoUrl="${TODO_URL:?set TODO_URL to the address of your list}"
  mkdir -p ../public/downloads
  cp app/build/outputs/apk/release/app-release.apk ../public/downloads/todo-widget.apk
  echo "Built public/downloads/todo-widget.apk"
  "$ANDROID_HOME"/build-tools/35.0.0/apksigner verify --print-certs ../public/downloads/todo-widget.apk | head -1
fi
