#!/bin/sh
# Playwright WebKit (headless WPE MiniBrowser) with the rootless deps from webkit-deps.mjs appended to
# the bundle's own LD_LIBRARY_PATH (the bundled wrapper replaces LD_LIBRARY_PATH, dropping them).
WK="${OBMP_WEBKIT_DIR:-$(ls -d "$HOME"/.cache/ms-playwright/webkit-* | sort | tail -1)}"
DEPS="${OBMP_WEBKIT_DEPS:-$HOME/.cache/ms-playwright/obmp-webkit-deps}"
case " $* " in *" --headless "*) M="$WK/minibrowser-wpe" ;; *) M="$WK/minibrowser-gtk" ;; esac
export WEBKIT_EXEC_PATH="$M/bin"
export WEBKIT_INJECTED_BUNDLE_PATH="$M/lib"
export WEBKIT_INSPECTOR_RESOURCES_PATH="$M/share"
export LD_LIBRARY_PATH="$M/lib:$M/sys/lib:$DEPS/usr/lib/x86_64-linux-gnu:$DEPS/lib/x86_64-linux-gnu"
export GST_PLUGIN_SYSTEM_PATH="$DEPS/usr/lib/x86_64-linux-gnu/gstreamer-1.0:/usr/lib/x86_64-linux-gnu/gstreamer-1.0"
export __EGL_VENDOR_LIBRARY_DIRS="$DEPS/usr/share/glvnd/egl_vendor.d:/usr/share/glvnd/egl_vendor.d"
export EGL_PLATFORM="${EGL_PLATFORM:-surfaceless}"
# TLS for https:// pages (live-prod.spec.ts): GLib finds its gnutls backend only through this module dir.
export GIO_EXTRA_MODULES="$DEPS/usr/lib/x86_64-linux-gnu/gio/modules"
exec "$M/bin/MiniBrowser" "$@"
