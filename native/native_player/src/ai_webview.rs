//! WebView2 host for the native player's AI sidebar lane.
//!
//! The AI sidebar is no longer a separate Electron BrowserWindow: it lives in
//! the exact same owned sidebar window the native player creates for its other
//! tabs (`window::create_sidebar` / `window::position_sidebar`). WebView2 only
//! paints the HTML inside that lane and forwards engine calls through the same
//! process bridge as the rest of the player.

use std::sync::mpsc::{self, Sender};

use anyhow::{anyhow, Context, Result};
use serde_json::{json, Value};
use windows::core::{HSTRING, Interface, PCWSTR};
use windows::Win32::Foundation::{E_POINTER, HWND, RECT};
use windows::Win32::UI::WindowsAndMessaging::GetClientRect;
use webview2_com::Microsoft::Web::WebView2::Win32::*;
use webview2_com::*;

/// Injected before any page script. Mirrors the small `window.biibiagent` surface
/// the AI sidebar uses and transports engine calls over WebView2's web message
/// channel; the native player thread answers them.
const BRIDGE_SCRIPT: &str = r#"
(function () {
  if (window.biibiagent && window.biibiagent.__nativeBridge) return;
  var pending = new Map();
  var listeners = {};
  var nextId = 1;
  function emit(name, value) {
    var list = listeners[name] || [];
    for (var i = 0; i < list.length; i++) {
      try { list[i](value); } catch (error) {}
    }
  }
  function unwrap(response) {
    return response && response.ok ? response.data : undefined;
  }
  function rpc(method, params) {
    return new Promise(function (resolve) {
      var id = nextId++;
      pending.set(id, resolve);
      window.chrome.webview.postMessage({ type: 'rpc', id: id, method: method, params: params || {} });
    });
  }
  window.chrome.webview.addEventListener('message', function (event) {
    var msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'rpc') {
      var resolve = pending.get(msg.id);
      if (!resolve) return;
      pending.delete(msg.id);
      resolve(msg.ok ? { ok: true, data: msg.data } : { ok: false, error: msg.error || 'request failed' });
    } else if (msg.type === 'event') {
      emit(msg.name, msg.value);
    }
  });
  function on(name, callback) {
    var list = listeners[name] || (listeners[name] = []);
    list.push(callback);
    return function () {
      listeners[name] = (listeners[name] || []).filter(function (item) { return item !== callback; });
    };
  }
  window.biibiagent = {
    __nativeBridge: true,
    call: function (method, params) { return rpc(method, params || {}); },
    on: on,
    settingsChanged: function (callback) { return on('settingsChanged', callback); },
    ai: {
      context: function () { return rpc('__ai.context', {}).then(unwrap); },
      close: function () { return rpc('__ai.close', {}).then(unwrap); },
      openVideo: function (options) {
        return rpc('__ai.openVideo', options || {}).then(function (response) {
          return response && response.ok ? (response.data || { ok: true }) : { ok: false, error: (response && response.error) || 'open failed' };
        });
      },
      openPoster: function (id) { return rpc('__ai.openPoster', { id: id }).then(unwrap); },
      onContext: function (callback) { return on('aiContext', callback); },
    },
    app: {
      navigateMain: function (route) { return rpc('__ai.navigateMain', { route: route }).then(unwrap); },
    },
  };
})();
"#;

pub struct AiWebView {
    controller: ICoreWebView2Controller,
    webview: ICoreWebView2,
    bounds: (i32, i32),
    visible: bool,
    dark: bool,
}

/// Opaque WebView2 default background matching the AI sidebar's theme color,
/// so no video or transparent surface shows through before the page paints.
/// Light paper: #f3efe7, dark ink: #0f1013.
fn ai_background_color(dark: bool) -> COREWEBVIEW2_COLOR {
    if dark {
        COREWEBVIEW2_COLOR { A: 255, R: 15, G: 16, B: 19 }
    } else {
        COREWEBVIEW2_COLOR { A: 255, R: 243, G: 239, B: 231 }
    }
}

impl AiWebView {
    /// Create the WebView2 controller as a child of `parent` (the native
    /// sidebar lane window), inject the bridge script and navigate to the
    /// built AI sidebar page served from `https://biibiagent.ai/ai.html` via a
    /// WebView2 virtual-host mapping of `folder`. Messages from the page and
    /// navigation status are sent through `tx` to the player thread.
    pub fn create(parent: HWND, folder: &str, tx: Sender<Value>, dark: bool) -> Result<Self> {
        unsafe {
            let mut client = RECT::default();
            let _ = GetClientRect(parent, &mut client);
            let width = (client.right - client.left).max(1);
            let height = (client.bottom - client.top).max(1);

            let data_folder = biibiagent::paths::root().join("webview2");
            let _ = std::fs::create_dir_all(&data_folder);
            let folder_wide = HSTRING::from(data_folder.to_string_lossy().as_ref());

            let environment = {
                let (env_tx, env_rx) = mpsc::channel();
                let folder_env = folder_wide.clone();
                CreateCoreWebView2EnvironmentCompletedHandler::wait_for_async_operation(
                    Box::new(move |handler| unsafe {
                        CreateCoreWebView2EnvironmentWithOptions(
                            PCWSTR::null(),
                            PCWSTR(folder_env.as_ptr()),
                            None::<&ICoreWebView2EnvironmentOptions>,
                            &handler,
                        )
                        .map_err(webview2_com::Error::WindowsError)
                    }),
                    Box::new(move |error_code, environment| {
                        error_code?;
                        env_tx
                            .send(environment.ok_or_else(|| windows::core::Error::from(E_POINTER)))
                            .ok();
                        Ok(())
                    }),
                )
                .context("WebView2 environment")?;
                env_rx
                    .recv()
                    .map_err(|_| anyhow!("WebView2 environment channel closed"))?
                    .map_err(|error| anyhow!("WebView2 environment: {error}"))?
            };

            let controller = {
                let (ctl_tx, ctl_rx) = mpsc::channel();
                CreateCoreWebView2ControllerCompletedHandler::wait_for_async_operation(
                    Box::new(move |handler| unsafe {
                        environment
                            .CreateCoreWebView2Controller(parent, &handler)
                            .map_err(webview2_com::Error::WindowsError)
                    }),
                    Box::new(move |error_code, controller| {
                        error_code?;
                        ctl_tx
                            .send(controller.ok_or_else(|| windows::core::Error::from(E_POINTER)))
                            .ok();
                        Ok(())
                    }),
                )
                .context("WebView2 controller")?;
                ctl_rx
                    .recv()
                    .map_err(|_| anyhow!("WebView2 controller channel closed"))?
                    .map_err(|error| anyhow!("WebView2 controller: {error}"))?
            };

            let webview = controller
                .CoreWebView2()
                .map_err(|error| anyhow!("WebView2 CoreWebView2: {error}"))?;

            if let Ok(controller2) = controller.cast::<ICoreWebView2Controller2>() {
                let _ = controller2.SetDefaultBackgroundColor(ai_background_color(dark));
            }

            if let Ok(settings) = webview.Settings() {
                let _ = settings.SetAreDefaultContextMenusEnabled(false);
                let _ = settings.SetAreDevToolsEnabled(false);
                let _ = settings.SetIsStatusBarEnabled(false);
                let _ = settings.SetIsZoomControlEnabled(false);
            }

            let script = HSTRING::from(BRIDGE_SCRIPT);
            let webview_script = webview.clone();
            AddScriptToExecuteOnDocumentCreatedCompletedHandler::wait_for_async_operation(
                Box::new(move |handler| unsafe {
                    webview_script
                        .AddScriptToExecuteOnDocumentCreated(PCWSTR(script.as_ptr()), &handler)
                        .map_err(webview2_com::Error::WindowsError)
                }),
                Box::new(|error_code, _id| error_code),
            )
            .context("WebView2 bridge script")?;

            let message_tx = tx.clone();
            let mut message_token = 0i64;
            webview.add_WebMessageReceived(
                &WebMessageReceivedEventHandler::create(Box::new(move |_sender, args| {
                    if let Some(args) = args {
                        let mut message = windows::core::PWSTR(std::ptr::null_mut());
                        if args.WebMessageAsJson(&mut message).is_ok() && !message.0.is_null() {
                            let text = CoTaskMemPWSTR::from(message).to_string();
                            if let Ok(value) = serde_json::from_str::<Value>(&text) {
                                let _ = message_tx.send(value);
                            }
                        }
                    }
                    Ok(())
                })),
                &mut message_token,
            )
            .map_err(|error| anyhow!("WebView2 message handler: {error}"))?;

            let nav_tx = tx;
            let mut nav_token = 0i64;
            webview.add_NavigationCompleted(
                &NavigationCompletedEventHandler::create(Box::new(move |_sender, args| {
                    let mut success = windows::core::BOOL(0);
                    if let Some(args) = args {
                        let _ = args.IsSuccess(&mut success);
                    }
                    let _ = nav_tx.send(json!({
                        "type": "navCompleted",
                        "success": success.as_bool(),
                    }));
                    Ok(())
                })),
                &mut nav_token,
            )
            .map_err(|error| anyhow!("WebView2 navigation handler: {error}"))?;

            controller
                .SetBounds(RECT {
                    left: 0,
                    top: 0,
                    right: width,
                    bottom: height,
                })
                .map_err(|error| anyhow!("WebView2 SetBounds: {error}"))?;
            controller
                .SetIsVisible(true)
                .map_err(|error| anyhow!("WebView2 SetIsVisible: {error}"))?;

            let webview3 = webview
                .cast::<ICoreWebView2_3>()
                .map_err(|error| anyhow!("WebView2 ICoreWebView2_3: {error}"))?;
            let host = HSTRING::from("biibiagent.ai");
            let folder = HSTRING::from(folder);
            webview3
                .SetVirtualHostNameToFolderMapping(
                    PCWSTR(host.as_ptr()),
                    PCWSTR(folder.as_ptr()),
                    COREWEBVIEW2_HOST_RESOURCE_ACCESS_KIND_ALLOW,
                )
                .map_err(|error| anyhow!("WebView2 virtual host: {error}"))?;
            let uri = HSTRING::from("https://biibiagent.ai/ai.html");
            webview
                .Navigate(PCWSTR(uri.as_ptr()))
                .map_err(|error| anyhow!("WebView2 Navigate: {error}"))?;

            Ok(Self {
                controller,
                webview,
                bounds: (width, height),
                visible: true,
                dark,
            })
        }
    }

    pub fn is_visible(&self) -> bool {
        self.visible
    }

    /// Keep the WebView2 default background on the active theme's solid color.
    pub fn set_dark(&mut self, dark: bool) {
        if self.dark == dark {
            return;
        }
        self.dark = dark;
        if let Ok(controller2) = self.controller.cast::<ICoreWebView2Controller2>() {
            let _ = unsafe {
                controller2.SetDefaultBackgroundColor(ai_background_color(dark))
            };
        }
    }

    pub fn set_visible(&mut self, visible: bool) {
        if self.visible == visible {
            return;
        }
        let _ = unsafe { self.controller.SetIsVisible(visible) };
        self.visible = visible;
    }

    pub fn sync_bounds(&mut self, width: i32, height: i32) {
        let width = width.max(1);
        let height = height.max(1);
        if self.bounds == (width, height) {
            return;
        }
        self.bounds = (width, height);
        let _ = unsafe {
            self.controller.SetBounds(RECT {
                left: 0,
                top: 0,
                right: width,
                bottom: height,
            })
        };
    }

    pub fn post_json(&self, value: &Value) {
        let text = value.to_string();
        let text = HSTRING::from(text);
        let _ = unsafe { self.webview.PostWebMessageAsJson(PCWSTR(text.as_ptr())) };
    }

    pub fn close(&mut self) {
        let _ = unsafe { self.controller.Close() };
        self.visible = false;
    }
}

impl Drop for AiWebView {
    fn drop(&mut self) {
        let _ = unsafe { self.controller.Close() };
    }
}

/// Locate the folder containing the built `ai.html` bundle for the WebView2
/// lane. Development builds use `<repo>/dist`; packaged builds stage the small
/// AI bundle to `resources/runtime/ai` next to the engine executable.
pub fn resolve_ai_folder() -> Option<String> {
    if let Ok(explicit) = std::env::var("BIIBIIAGENT_AI_FOLDER") {
        let path = std::path::PathBuf::from(explicit);
        if path.join("ai.html").is_file() {
            return Some(path.to_string_lossy().to_string());
        }
    }
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    let packaged = dir.join("ai");
    if packaged.join("ai.html").is_file() {
        return Some(packaged.to_string_lossy().to_string());
    }
    let dev = dir.parent()?.join("dist");
    if dev.join("ai.html").is_file() {
        return Some(dev.to_string_lossy().to_string());
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_background_is_solid_theme_color() {
        let light = ai_background_color(false);
        assert_eq!((light.A, light.R, light.G, light.B), (255, 243, 239, 231));
        let dark = ai_background_color(true);
        assert_eq!((dark.A, dark.R, dark.G, dark.B), (255, 15, 16, 19));
    }
}
