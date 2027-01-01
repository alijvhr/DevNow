use jni::{
    JNIEnv,
    objects::{JClass, JString},
    sys::{jboolean, jstring},
};

#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_alijvhr_devnow_MainActivity_launcher(
    mut env: JNIEnv,
    _: JClass,
    saved: JString,
    error: jboolean,
) -> jstring {
    let saved: String = env.get_string(&saved).unwrap().into();
    env.new_string(super::launcher(&saved, error != 0))
        .unwrap()
        .into_raw()
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_alijvhr_devnow_MainActivity_connect(
    mut env: JNIEnv,
    _: JClass,
    request: JString,
) -> jstring {
    let request: String = env.get_string(&request).unwrap().into();
    env.new_string(super::connect(&request).unwrap_or_default())
        .unwrap()
        .into_raw()
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_alijvhr_devnow_MainActivity_allowed(
    mut env: JNIEnv,
    _: JClass,
    base: JString,
    destination: JString,
) -> jboolean {
    let base: String = env.get_string(&base).unwrap().into();
    let destination: String = env.get_string(&destination).unwrap().into();
    super::allowed(&base, &destination).into()
}
