fn main() {
    println!("cargo:rerun-if-env-changed=DARTBIN_PI_RUNTIME_PUBLIC_KEY");
    println!("cargo:rerun-if-env-changed=PI_AGENT_DESKTOP_UPDATER_PUBLIC_KEY");
    println!("cargo:rerun-if-env-changed=DARTBIN_PI_UPDATE_MANIFEST_URL");
    println!("cargo:rerun-if-env-changed=DARTBIN_PI_TAURI_UPDATER_URL");
    tauri_build::build()
}
