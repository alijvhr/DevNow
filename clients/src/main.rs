#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(windows)]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    use devnow_client::{allowed, connect, launcher};
    use std::{cell::OnceCell, fs, path::PathBuf, rc::Rc};
    use tao::{
        dpi::LogicalSize,
        event::{Event, WindowEvent},
        event_loop::{ControlFlow, EventLoopBuilder},
        window::WindowBuilder,
    };
    use wry::{NewWindowResponse, WebContext, WebViewBuilder};

    let data = PathBuf::from(std::env::var("LOCALAPPDATA")?).join("DevNow");
    fs::create_dir_all(&data)?;
    let file = data.join("server.txt");
    let saved = fs::read_to_string(&file).unwrap_or_default();
    let events = EventLoopBuilder::<String>::with_user_event().build();
    let proxy = events.create_proxy();
    let window = WindowBuilder::new()
        .with_title("DevNow")
        .with_inner_size(LogicalSize::new(1152, 800))
        .build(&events)?;
    let mut context = WebContext::new(Some(data.join("WebView")));
    let active = Rc::new(OnceCell::<String>::new());
    let current = active.clone();
    let view = WebViewBuilder::new_with_web_context(&mut context)
        .with_html(launcher(&saved, false))
        .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
        .with_navigation_handler(move |url| {
            if let Some(base) = current.get() {
                return allowed(base, &url);
            }
            if url == "about:blank" {
                return true;
            }
            let _ = proxy.send_event(url);
            false
        })
        .build(&window)?;

    events.run(move |event, _, flow| {
        *flow = ControlFlow::Wait;
        match event {
            Event::UserEvent(request) if active.get().is_none() => {
                if let Some(server) = connect(&request) {
                    let _ = fs::write(&file, &server);
                    let _ = view.load_url(active.get_or_init(|| server));
                } else {
                    let _ = view.load_html(&launcher(&saved, true));
                }
            }
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => *flow = ControlFlow::Exit,
            _ => {}
        }
    })
}

#[cfg(not(windows))]
fn main() {}
