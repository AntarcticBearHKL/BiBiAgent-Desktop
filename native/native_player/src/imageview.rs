//! A separate top-level page for one comment image. The sidebar keeps small
//! square thumbnails; clicking one opens this window with the full-resolution
//! image (and GIF animation) so the player stays untouched underneath.

use std::ffi::c_void;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use windows::core::PCWSTR;
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{
    BeginPaint, BitBlt, CreateCompatibleDC, CreateDIBSection, CreatePen, CreateSolidBrush,
    DeleteDC, DeleteObject, EndPaint, FillRect, GetMonitorInfoW, LineTo, MonitorFromWindow,
    MoveToEx, SelectObject, SetStretchBltMode, StretchDIBits, UpdateWindow, BITMAPINFO,
    BITMAPINFOHEADER, BI_RGB, COLORONCOLOR, DIB_RGB_COLORS, HALFTONE, HBRUSH, HBITMAP, HDC,
    HGDIOBJ, InvalidateRect, MONITORINFO, MONITOR_DEFAULTTONEAREST, PAINTSTRUCT, PS_SOLID,
    SRCCOPY,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::HiDpi::GetDpiForWindow;
use windows::Win32::UI::Input::KeyboardAndMouse::{ReleaseCapture, SetCapture, VK_ESCAPE};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetClientRect,
    GetMessageW, GetSystemMetrics, GetWindowLongPtrW, KillTimer, LoadCursorW, PostMessageW,
    PostQuitMessage, RegisterClassW, SetCursor, SetTimer, SetWindowLongPtrW, SetWindowPos,
    ShowWindow, TranslateMessage,
    CS_DBLCLKS, GWLP_USERDATA, HWND_TOPMOST, IDC_ARROW, IDC_HAND, MSG, SM_CXSCREEN,
    SM_CYSCREEN, SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW, SW_SHOW,
    WM_CLOSE, WM_DESTROY, WM_ERASEBKGND, WM_KEYDOWN, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEMOVE,
    WM_MOUSEWHEEL, WM_NCDESTROY, WM_PAINT, WM_SETCURSOR, WM_SIZE, WM_TIMER, WNDCLASSW,
    WS_EX_APPWINDOW, WS_EX_TOPMOST, WS_POPUP, WS_VISIBLE,
};

use crate::overlay::MediaImageData;

const WM_APP_IMAGE_READY: u32 = 0x8000 + 1;

fn dpi_scale(hwnd: HWND) -> f32 {
    unsafe { GetDpiForWindow(hwnd).max(96) as f32 / 96.0 }
}

/// Floating close button in the top-right corner. The viewer is a borderless
/// preview window, so this is its only permanent chrome.
fn close_rect(width: i32, height: i32, scale: f32) -> RECT {
    let size = (44.0 * scale).round() as i32;
    let margin = (18.0 * scale).round() as i32;
    let right = (width - margin).max(0);
    let bottom = (margin + size).min(height.max(0));
    RECT {
        left: (right - size).max(0),
        top: margin.min(height.max(0)),
        right,
        bottom,
    }
}

struct ViewerState {
    image: Option<MediaImageData>,
    pending: Arc<Mutex<Option<MediaImageData>>>,
    frame: usize,
    zoom: f32,
    offset: (f32, f32),
    dragging: bool,
    last: (f32, f32),
    bgra: Vec<u8>,
    bgra_frame: usize,
    brush: HBRUSH,
    close_bg: HBRUSH,
    close_bg_hover: HBRUSH,
    close_hover: bool,
    /// One client-sized back buffer. Painting goes through it so the old
    /// picture is never replaced piecemeal while a drag is in flight.
    buffer_dc: HDC,
    buffer_bitmap: HBITMAP,
    buffer_old: HGDIOBJ,
    buffer_size: (i32, i32),
}

impl ViewerState {
    fn new(image: Option<MediaImageData>, pending: Arc<Mutex<Option<MediaImageData>>>) -> Self {
        Self {
            image,
            pending,
            frame: 0,
            zoom: 1.0,
            offset: (0.0, 0.0),
            dragging: false,
            last: (0.0, 0.0),
            bgra: Vec::new(),
            bgra_frame: usize::MAX,
            brush: unsafe { CreateSolidBrush(COLORREF(0x00141618)) },
            close_bg: unsafe { CreateSolidBrush(COLORREF(0x00222222)) },
            close_bg_hover: unsafe { CreateSolidBrush(COLORREF(0x00383838)) },
            close_hover: false,
            buffer_dc: HDC::default(),
            buffer_bitmap: HBITMAP::default(),
            buffer_old: HGDIOBJ::default(),
            buffer_size: (0, 0),
        }
    }

    fn frames(&self) -> usize {
        self.image
            .as_ref()
            .map(|image| image.frames.len())
            .unwrap_or(0)
    }

    fn frame_delay(&self) -> Duration {
        self.image
            .as_ref()
            .and_then(|image| image.frames.get(self.frame))
            .map(|frame| Duration::from_millis(frame.delay_ms.clamp(30, 1000) as u64))
            .unwrap_or(Duration::from_millis(100))
    }

    fn prepare_bgra(&mut self) {
        let Some(image) = self.image.as_ref() else {
            self.bgra.clear();
            return;
        };
        if self.bgra_frame == self.frame && !self.bgra.is_empty() {
            return;
        }
        let Some(frame) = image.frames.get(self.frame) else {
            self.bgra.clear();
            return;
        };
        let width = image.width.max(1) as usize;
        let height = image.height.max(1) as usize;
        let count = width * height;
        self.bgra.resize(count * 4, 0);
        let background = [16u16, 20, 22];
        for (index, pixel) in frame.rgba.chunks_exact(4).take(count).enumerate() {
            let alpha = pixel[3] as u16;
            let inverse = 255 - alpha;
            let base = index * 4;
            for channel in 0..3 {
                let value = (pixel[2 - channel] as u16 * alpha + background[channel] * inverse) / 255;
                self.bgra[base + channel] = value as u8;
            }
            self.bgra[base + 3] = 255;
        }
        self.bgra_frame = self.frame;
    }

    /// Lazily (re)create the client-sized back buffer.
    fn ensure_buffer(&mut self, width: i32, height: i32) -> bool {
        if width <= 0 || height <= 0 {
            return false;
        }
        if self.buffer_size == (width, height) && !self.buffer_dc.is_invalid() {
            return true;
        }
        self.drop_buffer();
        unsafe {
            let dc = CreateCompatibleDC(None);
            if dc.is_invalid() {
                return false;
            }
            let mut info: BITMAPINFO = std::mem::zeroed();
            info.bmiHeader = BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0 as u32,
                ..Default::default()
            };
            let mut bits: *mut c_void = std::ptr::null_mut();
            let bitmap = match CreateDIBSection(Some(dc), &info, DIB_RGB_COLORS, &mut bits, None, 0) {
                Ok(bitmap) => bitmap,
                Err(_) => {
                    let _ = DeleteDC(dc);
                    return false;
                }
            };
            let old = SelectObject(dc, HGDIOBJ(bitmap.0));
            self.buffer_dc = dc;
            self.buffer_bitmap = bitmap;
            self.buffer_old = old;
            self.buffer_size = (width, height);
            true
        }
    }

    fn drop_buffer(&mut self) {
        unsafe {
            if !self.buffer_dc.is_invalid() {
                if !self.buffer_old.is_invalid() {
                    let _ = SelectObject(self.buffer_dc, self.buffer_old);
                }
                let _ = DeleteDC(self.buffer_dc);
            }
            if !self.buffer_bitmap.is_invalid() {
                let _ = DeleteObject(HGDIOBJ(self.buffer_bitmap.0));
            }
        }
        self.buffer_dc = HDC::default();
        self.buffer_bitmap = HBITMAP::default();
        self.buffer_old = HGDIOBJ::default();
        self.buffer_size = (0, 0);
    }
}

/// Open a viewer immediately with `initial` (usually the sidebar thumbnail) and
/// replace it when `load` returns the original image. The window no longer
/// waits for a full-resolution download before it appears.
pub fn open_async<F>(owner: HWND, initial: Option<MediaImageData>, title: String, load: F)
where
    F: FnOnce() -> Option<MediaImageData> + Send + 'static,
{
    let owner_raw = owner.0 as isize;
    let load: Box<dyn FnOnce() -> Option<MediaImageData> + Send> = Box::new(load);
    let _ = std::thread::Builder::new()
        .name("comment-image-page".into())
        .spawn(move || unsafe {
            if let Err(error) = run(HWND(owner_raw as *mut c_void), initial, &title, load) {
                crate::log::line(&format!("comment image page failed err={error:#}"));
            }
        });
}

pub fn open(owner: HWND, image: MediaImageData, title: String) {
    open_async(owner, Some(image), title, || None);
}

unsafe fn run(
    owner: HWND,
    initial: Option<MediaImageData>,
    title: &str,
    load: Box<dyn FnOnce() -> Option<MediaImageData> + Send>,
) -> anyhow::Result<()> {
    let instance = GetModuleHandleW(None)?;
    let class = windows::core::w!("O11A1CommentImage");
    static REGISTERED: std::sync::OnceLock<()> = std::sync::OnceLock::new();
    if REGISTERED.get().is_none() {
        let cursor = LoadCursorW(None, IDC_ARROW)?;
        let wc = WNDCLASSW {
            style: CS_DBLCLKS,
            lpfnWndProc: Some(wndproc),
            cbClsExtra: 0,
            cbWndExtra: 0,
            hInstance: instance.into(),
            hIcon: Default::default(),
            hCursor: cursor,
            hbrBackground: Default::default(),
            lpszMenuName: PCWSTR::null(),
            lpszClassName: class,
        };
        let atom = RegisterClassW(&wc);
        if atom == 0 {
            let error = windows::core::Error::from_thread();
            if error.code().0 as u32 != 0x8007_0582 {
                return Err(error.into());
            }
        }
        let _ = REGISTERED.set(());
    }
    // A borderless preview window, not a full-screen takeover. It opens on the
    // monitor that owns the player, uses most of the work area but leaves the
    // desktop visible around it, and centers itself. The floating × is the
    // only permanent chrome.
    let monitor = MonitorFromWindow(owner, MONITOR_DEFAULTTONEAREST);
    let mut monitor_info = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    let work = if GetMonitorInfoW(monitor, &mut monitor_info).as_bool() {
        monitor_info.rcWork
    } else {
        RECT {
            left: 0,
            top: 0,
            right: GetSystemMetrics(SM_CXSCREEN).max(1),
            bottom: GetSystemMetrics(SM_CYSCREEN).max(1),
        }
    };
    let work_w = (work.right - work.left).max(1);
    let work_h = (work.bottom - work.top).max(1);
    let width = (work_w - 200).clamp(720, 1180).min(work_w);
    let height = (work_h - 180).clamp(460, 800).min(work_h);
    let x = work.left + (work_w - width) / 2;
    let y = work.top + (work_h - height) / 2;
    let hwnd = CreateWindowExW(
        WS_EX_APPWINDOW | WS_EX_TOPMOST,
        class,
        PCWSTR::null(),
        WS_POPUP | WS_VISIBLE,
        x,
        y,
        width,
        height,
        None,
        None,
        Some(instance.into()),
        None,
    )?;
    let _ = title;
    if hwnd.0.is_null() {
        anyhow::bail!("CreateWindowExW returned null");
    }
    let pending = Arc::new(Mutex::new(None));
    let state = Box::new(ViewerState::new(initial, pending.clone()));
    SetWindowLongPtrW(hwnd, GWLP_USERDATA, Box::into_raw(state) as isize);
    let delay = {
        let state = &*(GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *const ViewerState);
        if state.frames() > 1 {
            state.frame_delay().as_millis().clamp(30, 1000) as u32
        } else {
            0
        }
    };
    if delay > 0 {
        SetTimer(Some(hwnd), 1, delay, None);
    }
    let _ = owner;
    let _ = ShowWindow(hwnd, SW_SHOW);
    let _ = UpdateWindow(hwnd);
    crate::window::activate_new_window(hwnd);
    // Reassert the topmost band after activation. Windows can otherwise leave
    // the fresh popup under the Electron shell even though the ex-style says
    // TOPMOST, which reads as "clicking a comment image did nothing".
    let _ = SetWindowPos(
        hwnd,
        Some(HWND_TOPMOST),
        0,
        0,
        0,
        0,
        SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW,
    );
    crate::log::line(&format!(
        "comment image page shown hwnd={:?} size={width}x{height}",
        hwnd.0
    ));

    // Fetch the original beside the visible thumbnail. Posting the result
    // keeps all state mutation on the window thread.
    let loader_hwnd = hwnd.0 as isize;
    let loader_pending = pending.clone();
    let _ = std::thread::Builder::new()
        .name("comment-image-load".into())
        .spawn(move || {
            let loaded = load();
            if let Some(image) = loaded {
                if let Ok(mut slot) = loader_pending.lock() {
                    *slot = Some(image);
                }
                unsafe {
                    let _ = PostMessageW(
                        Some(HWND(loader_hwnd as *mut c_void)),
                        WM_APP_IMAGE_READY,
                        WPARAM(0),
                        LPARAM(0),
                    );
                }
            }
        });

    let mut message = MSG::default();
    while GetMessageW(&mut message, None, 0, 0).as_bool() {
        let _ = TranslateMessage(&message);
        DispatchMessageW(&message);
    }
    Ok(())
}

unsafe extern "system" fn wndproc(hwnd: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    let pointer = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut ViewerState;
    match message {
        WM_ERASEBKGND => LRESULT(1),
        WM_APP_IMAGE_READY => {
            if !pointer.is_null() {
                let state = &mut *pointer;
                let loaded = state.pending.lock().ok().and_then(|mut slot| slot.take());
                if let Some(image) = loaded {
                    let animated = image.frames.len() > 1;
                    state.image = Some(image);
                    state.frame = 0;
                    state.bgra_frame = usize::MAX;
                    state.bgra.clear();
                    let delay = state.frame_delay().as_millis().clamp(30, 1000) as u32;
                    if animated {
                        SetTimer(Some(hwnd), 1, delay, None);
                    } else {
                        let _ = KillTimer(Some(hwnd), 1);
                    }
                    let _ = InvalidateRect(Some(hwnd), None, false);
                }
            }
            LRESULT(0)
        }
        WM_PAINT => {
            if pointer.is_null() {
                return DefWindowProcW(hwnd, message, wparam, lparam);
            }
            let state = &mut *pointer;
            state.prepare_bgra();
            let mut paint = PAINTSTRUCT::default();
            let hdc = BeginPaint(hwnd, &mut paint);
            let mut client = RECT::default();
            let _ = GetClientRect(hwnd, &mut client);
            let width = client.right.max(1);
            let height = client.bottom.max(1);
            let rect = RECT {
                left: 0,
                top: 0,
                right: width,
                bottom: height,
            };
            let buffered = state.ensure_buffer(width, height);
            let target = if buffered { state.buffer_dc } else { hdc };
            let ui_scale = dpi_scale(hwnd);
            let _ = FillRect(target, &rect, state.brush);
            if let Some(image) = state.image.as_ref() {
                if !state.bgra.is_empty() {
                    let image_w = image.width.max(1);
                    let image_h = image.height.max(1);
                    let margin = 24.0 * ui_scale;
                    let fit = ((width as f32 - margin * 2.0) / image_w as f32)
                        .min((height as f32 - margin * 2.0) / image_h as f32)
                        .max(0.01);
                    let scale = fit * state.zoom.clamp(0.4, 8.0);
                    let draw_w = image_w as f32 * scale;
                    let draw_h = image_h as f32 * scale;
                    let left = (width as f32 - draw_w) * 0.5 + state.offset.0;
                    let top = (height as f32 - draw_h) * 0.5 + state.offset.1;
                    let mut info: BITMAPINFO = std::mem::zeroed();
                    info.bmiHeader = BITMAPINFOHEADER {
                        biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                        biWidth: image_w as i32,
                        biHeight: -(image_h as i32),
                        biPlanes: 1,
                        biBitCount: 32,
                        biCompression: BI_RGB.0 as u32,
                        ..Default::default()
                    };
                    // HALFTONE looks right at rest; COLORONCOLOR skips the
                    // expensive resampling during a drag, where the eye only
                    // follows the motion.
                    let _ = SetStretchBltMode(
                        target,
                        if state.dragging { COLORONCOLOR } else { HALFTONE },
                    );
                    let _ = StretchDIBits(
                        target,
                        left.round() as i32,
                        top.round() as i32,
                        draw_w.round() as i32,
                        draw_h.round() as i32,
                        0,
                        0,
                        image_w as i32,
                        image_h as i32,
                        Some(state.bgra.as_ptr() as *const c_void),
                        &info,
                        DIB_RGB_COLORS,
                        SRCCOPY,
                    );
                }
            }
            let close = close_rect(width, height, ui_scale);
            let _ = FillRect(
                target,
                &close,
                if state.close_hover {
                    state.close_bg_hover
                } else {
                    state.close_bg
                },
            );
            let pen = CreatePen(
                PS_SOLID,
                (2.0 * ui_scale).round().max(1.0) as i32,
                COLORREF(0x00e8e8e8),
            );
            if !pen.is_invalid() {
                let old = SelectObject(target, HGDIOBJ(pen.0));
                let inset = (13.0 * ui_scale).round() as i32;
                let _ = MoveToEx(target, close.left + inset, close.top + inset, None);
                let _ = LineTo(target, close.right - inset, close.bottom - inset);
                let _ = MoveToEx(target, close.right - inset, close.top + inset, None);
                let _ = LineTo(target, close.left + inset, close.bottom - inset);
                SelectObject(target, old);
                let _ = DeleteObject(HGDIOBJ(pen.0));
            }
            if buffered {
                let _ = BitBlt(hdc, 0, 0, width, height, Some(target), 0, 0, SRCCOPY);
            }
            let _ = EndPaint(hwnd, &paint);
            LRESULT(0)
        }
        WM_TIMER => {
            if !pointer.is_null() {
                let state = &mut *pointer;
                let frames = state.frames();
                if frames > 1 {
                    state.frame = (state.frame + 1) % frames;
                    state.bgra_frame = usize::MAX;
                    let delay = state.frame_delay().as_millis().clamp(30, 1000) as u32;
                    SetTimer(Some(hwnd), 1, delay, None);
                    let _ = InvalidateRect(Some(hwnd), None, false);
                }
            }
            LRESULT(0)
        }
        WM_MOUSEWHEEL => {
            if !pointer.is_null() {
                let state = &mut *pointer;
                let delta = ((wparam.0 >> 16) & 0xffff) as i16;
                let factor = if delta > 0 { 1.12 } else { 0.89 };
                state.zoom = (state.zoom * factor).clamp(0.4, 8.0);
                let _ = InvalidateRect(Some(hwnd), None, false);
            }
            LRESULT(0)
        }
        WM_LBUTTONDOWN => {
            if !pointer.is_null() {
                let state = &mut *pointer;
                let x = (lparam.0 & 0xffff) as i16 as f32;
                let y = ((lparam.0 >> 16) & 0xffff) as i16 as f32;
                let mut client = RECT::default();
                let _ = GetClientRect(hwnd, &mut client);
                let close = close_rect(
                    client.right.max(1),
                    client.bottom.max(1),
                    dpi_scale(hwnd),
                );
                if x >= close.left as f32
                    && x <= close.right as f32
                    && y >= close.top as f32
                    && y <= close.bottom as f32
                {
                    let _ = DestroyWindow(hwnd);
                    return LRESULT(0);
                }
                state.dragging = true;
                state.close_hover = false;
                state.last = (x, y);
                let _ = SetCapture(hwnd);
            }
            LRESULT(0)
        }
        WM_MOUSEMOVE => {
            if !pointer.is_null() {
                let state = &mut *pointer;
                let x = (lparam.0 & 0xffff) as i16 as f32;
                let y = ((lparam.0 >> 16) & 0xffff) as i16 as f32;
                if state.dragging {
                    state.offset.0 += x - state.last.0;
                    state.offset.1 += y - state.last.1;
                    state.last = (x, y);
                    let _ = InvalidateRect(Some(hwnd), None, false);
                } else {
                    let mut client = RECT::default();
                    let _ = GetClientRect(hwnd, &mut client);
                    let close = close_rect(
                        client.right.max(1),
                        client.bottom.max(1),
                        dpi_scale(hwnd),
                    );
                    let hover = x >= close.left as f32
                        && x <= close.right as f32
                        && y >= close.top as f32
                        && y <= close.bottom as f32;
                    if hover != state.close_hover {
                        state.close_hover = hover;
                        let _ = InvalidateRect(Some(hwnd), None, false);
                    }
                }
            }
            LRESULT(0)
        }
        WM_SETCURSOR => {
            if !pointer.is_null() {
                let state = &*pointer;
                if state.close_hover {
                    if let Ok(cursor) = LoadCursorW(None, IDC_HAND) {
                        let _ = SetCursor(Some(cursor));
                        return LRESULT(1);
                    }
                }
            }
            DefWindowProcW(hwnd, message, wparam, lparam)
        }
        WM_LBUTTONUP => {
            if !pointer.is_null() {
                let state = &mut *pointer;
                state.dragging = false;
                let _ = ReleaseCapture();
                // Repaint once with HALFTONE for the final crisp position.
                let _ = InvalidateRect(Some(hwnd), None, false);
            }
            LRESULT(0)
        }
        WM_KEYDOWN => {
            if wparam.0 as u32 == VK_ESCAPE.0 as u32 {
                let _ = DestroyWindow(hwnd);
            }
            LRESULT(0)
        }
        WM_SIZE => {
            let _ = InvalidateRect(Some(hwnd), None, false);
            LRESULT(0)
        }
        WM_CLOSE => {
            let _ = DestroyWindow(hwnd);
            LRESULT(0)
        }
        WM_DESTROY => {
            let _ = KillTimer(Some(hwnd), 1);
            PostQuitMessage(0);
            LRESULT(0)
        }
        WM_NCDESTROY => {
            if !pointer.is_null() {
                let mut state = Box::from_raw(pointer);
                state.drop_buffer();
                let _ = DeleteObject(HGDIOBJ(state.brush.0));
                let _ = DeleteObject(HGDIOBJ(state.close_bg.0));
                let _ = DeleteObject(HGDIOBJ(state.close_bg_hover.0));
                SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
            }
            DefWindowProcW(hwnd, message, wparam, lparam)
        }
        _ => DefWindowProcW(hwnd, message, wparam, lparam),
    }
}

