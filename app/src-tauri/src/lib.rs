mod cli_link;
mod commands;
mod crew;
mod cutover_backup;
mod herdr;
mod keychain;
mod login_path;
mod paths;
mod place;
mod proc;
mod projects;
mod pty;
mod quota_line;
mod reader;
mod readers;
mod readings;
mod redact;
mod recent;
mod remote;
mod search;
mod staleness;
mod store;
mod system;
mod tray;

use std::path::Path;
use tauri::{Manager, RunEvent, WindowEvent};

pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(
            tauri_plugin_log::Builder::new()
                .targets([
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::LogDir {
                        file_name: Some("kinas".into()),
                    }),
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Stdout),
                ])
                // The plugin's defaults are a 40 KB file deleted outright when it fills (`KeepOne`). That threw
                // the evidence away twice on 2026-09-16 while the frozen window and the slow first read were
                // being diagnosed — once in the middle of a measuring run, which read as a hung app. 2 MiB a
                // file and five files holds several sessions, caps the folder at 10 MiB rather than growing
                // without end, and never discards everything at once. Rotation renames the filled file to
                // `kinas_<date>.log` and reopens `kinas.log`, so anything reading the live path keeps working:
                // `scripts/acceptance.sh` reads `kinas.log` by name, and its §5.3 secret scan globs the whole
                // folder, so the rotated files are scanned too.
                .max_file_size(2 * 1024 * 1024)
                .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepSome(5))
                .level(log::LevelFilter::Info)
                .build(),
        );
    let builder = builder
        .plugin(tauri_plugin_global_shortcut::Builder::new().with_handler(system::on_hotkey).build())
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, None))
        // The save sheet behind the reader's Download, opened from Rust only (reader/export.rs). No capability
        // grants a `dialog:*` permission, so the webview cannot raise a dialog of its own: Tauri checks the ACL
        // on every `plugin:` command, and registering a plugin grants nothing.
        .plugin(tauri_plugin_dialog::init())
        .manage(system::SystemState::default());
    #[cfg(feature = "e2e")]
    let builder = builder.plugin(tauri_plugin_wdio_webdriver::init());

    let app = builder
        .setup(|app| {
            // e2e launches run as background apps: no Dock icon, no stolen focus while Miguel works.
            #[cfg(all(feature = "e2e", target_os = "macos"))]
            if std::env::var("KINAS_E2E_NO_SYSTEM_HOOKS").as_deref() == Ok("1") {
                app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            }
            let dir = paths::data_dir(app.handle())?;
            match store::Store::open(&dir) {
                Ok(store) => {
                    log::info!("store open at {}", store.path().display());
                    // Settings → Appearance, before the page draws: a launch on the light ground never shows the
                    // dark one first. Here rather than in system::setup, which e2e launches partly skip.
                    let (_, theme) = system::stored_appearance(system::get_setting(&store.conn(), store.org_id(), "appearance"));
                    if let Some(window) = app.get_webview_window("main") {
                        system::apply_appearance(&window, theme);
                    }
                    // The e2e's engine (debug builds only): `KINAS_E2E_ENGINE=hermes|<target>|<label>`, ignored if malformed.
                    #[cfg(debug_assertions)]
                    crew::engine_read::apply_e2e_engine(&store.conn(), store.org_id(), std::env::var("KINAS_E2E_ENGINE").ok().as_deref());
                    app.manage(store);
                    // Reader R15: `kinas open` reaches this instance through <data dir>/kinas.sock.
                    reader::socket::start(app.handle().clone(), &dir);
                    let keys = readers::runtime::start(app.handle(), dir.clone());
                    app.manage(keychain::Keys(keys));
                    // R35: ~/.local/bin/kinas → the CLI in this bundle, never clobbering anything else.
                    let link = cli_link::ensure_for_running_app();
                    // The state only (ADR 0007): the link's paths are the captain's, not the log's.
                    log::info!("cli link: {}", link.word());
                    app.manage(cli_link::CliLink(link));
                    // R39: the menu bar item.
                    if let Err(e) = tray::install(app.handle()) {
                        log::error!("menu bar item: {e}");
                    }
                    // R29, R30: launch at login and the global hotkey.
                    system::setup(app.handle());
                }
                Err(error) => {
                    // Nothing works without the store (PRD §3.1 step 1): say where and why, then quit.
                    log::error!("store failed to open at {}: {error}", dir.display());
                    fatal_dialog(&dir.join(store::DB_FILE), &error);
                    std::process::exit(1);
                }
            }
            Ok(())
        })
        .manage(pty::PtyState::default())
        .manage(projects::ProjectsCache::default())
        .manage(reader::ReaderState::default())
        .manage(reader::changes::ChangesState::default())
        .manage(search::Index::default())
        .manage(cutover_backup::BackupRoot::from_env())
        .manage(recent::RecentMemory::default())
        .invoke_handler(tauri::generate_handler![
            commands::store_info,
            commands::pty_start,
            pty::pane_session,
            commands::pty_write,
            commands::pty_write_binary,
            commands::pty_resize,
            commands::pty_pid,
            commands::clipboard_write_text,
            commands::get_usage_snapshot,
            commands::set_usage_visible,
            commands::refresh_readings,
            crew::crew_snapshot,
            crew::set_crew_visible,
            crew::crew_settings,
            place::get_place,
            place::set_place,
            crew::remote_cmds::remote_hello,
            crew::remote_cmds::remote_install,
            crew::engine_cutover::crew_factory_data,
            crew::engine_factory::crew_engine_factory,
            crew::remote_cmds::remote_pair_start,
            crew::remote_cmds::remote_phones,
            crew::remote_cmds::remote_test_notification,
            crew::remote_cmds::remote_unpair,
            crew::remote_cmds::place_status,
            crew::crew_launch,
            crew::crew_task,
            crew::engine::crew_worker_log,
            crew::engine::crew_decide,
            crew::engine_write::crew_answer_engine,
            crew::engine_write::crew_deny_engine,
            crew::engine_write::crew_escalate_engine,
            crew::engine_write::crew_retry_engine,
            crew::engine_write::crew_submit,
            crew::engine_write::crew_set_allowlist,
            crew::engine_write::crew_set_default_model,
            crew::engine_cutover::crew_cutover_status,
            crew::engine_cutover::crew_backup_store,
            crew::engine_cutover::crew_record_first_task,
            crew::engine_cutover::crew_record_reboot_check,
            crew::engine_cutover::crew_set_engine,
            crew::engine_cutover::crew_finish_cutover,
            crew::engine_cutover::crew_save_engine_address,
            crew::crew_focus_pane,
            crew::crew_open_pr,
            crew::crew_answer,
            crew::crew_seen,
            crew::crew_record_order,
            crew::crew_add,
            tray::tray_title,
            crew::crew_pane_state,
            commands::ollama_key_status,
            commands::save_ollama_key,
            commands::remove_ollama_key,
            commands::convex_key_status,
            commands::save_convex_key,
            commands::remove_convex_key,
            commands::set_convex_deployment,
            commands::set_convex_plan,
            commands::hostinger_key_status,
            commands::save_hostinger_token,
            commands::remove_hostinger_token,
            commands::hostinger_list_vms,
            commands::set_hostinger_vm,
            commands::cli_link_status,
            commands::get_settings,
            commands::set_org_name,
            commands::set_reader_editor,
            commands::set_projects_root,
            commands::set_appearance,
            commands::set_accent,
            commands::set_menu_bar_quota,
            commands::set_global_hotkey,
            commands::set_launch_at_login,
            commands::get_ui_prefs,
            commands::set_shortcuts,
            commands::set_sidebar_visible,
            commands::set_reader_width,
            commands::set_reader_side,
            projects::list_projects,
            projects::set_folder_category,
            projects::set_folder_internal,
            projects::set_folder_hidden,
            projects::set_folder_removed,
            projects::add_client_folder,
            reader::reader_open,
            reader::reader_read_text,
            reader::reader_list_dir,
            reader::reader_read_image,
            reader::reader_confirm,
            reader::reader_allow_click,
            reader::reader_close,
            reader::open_external,
            reader::reader_rendered,
            reader::reader_open_in_editor,
            reader::reader_open_in_terminal,
            reader::export::reader_export,
            reader::reader_print,
            reader::pins::reader_pins,
            reader::pins::reader_pin,
            reader::pins::reader_unpin,
            search::files_index_warm,
            search::files_search,
            recent::recent_list,
            recent::recent_push,
            reader::workspace::herdr_workspaces,
            reader::workspace::herdr_focus_workspace,
            reader::changes::tree_changes_watch,
            reader::changes::tree_changes_refresh,
            reader::changes::tree_changes_diff,
            reader::export::tree_changes_export,
            reader::changes::crew::tree_changes_crew_diff,
            reader::export::tree_changes_crew_export,
        ])
        // A reload of the window (WebKit's right-click Reload) starts every file tree afresh: no record of what changed
        // survives it (tree changes rule 17). `Started`, so the records are gone before the new page asks for them.
        .on_page_load(|webview, payload| {
            if webview.label() == "main" && payload.event() == tauri::webview::PageLoadEvent::Started {
                reader::changes::on_page_load(webview.app_handle());
                // The page will start the pane off the main thread: what it sends before that start begins waits for
                // the new session, never the old page's shell.
                if let Some(pty) = webview.app_handle().try_state::<pty::PtyState>() {
                    pty.hold();
                }
            }
        })
        .on_window_event(|window, event| match event {
            // Closing the window hides it; the app, its readers and the terminal keep running (R28).
            WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                let _ = window.hide();
            }
            // The first mate (build spec §7 Window focus): the stamps behind Home's "since", off the main thread.
            WindowEvent::Focused(focused) => {
                let app = window.app_handle().clone();
                let focused = *focused;
                std::thread::spawn(move || {
                    let store = app.state::<store::Store>();
                    let conn = store.conn();
                    let now = store::now_ms();
                    if let Err(e) = crew::focus::stamp(&conn, store.org_id(), focused, now) {
                        log::warn!("crew: the focus stamp was not written: {e}");
                    }
                    // The span behind "While you were away" (slice 11.2): opened on gain, ended on loss.
                    let change = if focused { crew::focus::Focus::Gained } else { crew::focus::Focus::Lost };
                    if let Err(e) = crew::focus::span(&conn, store.org_id(), change, now) {
                        log::warn!("crew: the focus span was not written: {e}");
                    }
                });
            }
            _ => {}
        })
        .build(tauri::generate_context!())
        .expect("error while building Kinas");

    app.run(|handle, event| match event {
        // ⌘Q: hang up the terminal's child, SIGKILL after 2 s. Herdr's server keeps its sessions (R28).
        RunEvent::Exit => {
            if let Some(pty) = handle.try_state::<pty::PtyState>() {
                pty.shutdown();
            }
            // Only the socket this instance bound; another Kinas's live socket stays (reader R16).
            if let Some(socket) = handle.try_state::<reader::ReaderState>().and_then(|r| r.lock().socket.clone()) {
                let _ = std::fs::remove_file(socket);
            }
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => {
            if let Some(window) = handle.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }
        }
        _ => {}
    });
}

/// A blocking alert shown before the app quits. `osascript` needs no extra dependency and works
/// before any window exists.
fn fatal_dialog(db_path: &Path, error: &str) {
    let escape = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
    let script = format!(
        "display alert \"Kinas can't open its database\" message \"{}\n\n{}\" as critical buttons {{\"Quit\"}} default button \"Quit\"",
        escape(&db_path.display().to_string()),
        escape(error)
    );
    let _ = std::process::Command::new("/usr/bin/osascript").args(["-e", &script]).status();
}
