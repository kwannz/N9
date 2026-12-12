set(T4_REPO_ROOT "${CMAKE_CURRENT_LIST_DIR}/../../../../..")
set(T4_GHOSTTY_JNILIBS "${T4_REPO_ROOT}/apps/mobile/modules/t4-terminal/android/src/main/jniLibs")

add_library(t4-ghostty-vt SHARED IMPORTED)
set_target_properties(
  t4-ghostty-vt
  PROPERTIES IMPORTED_LOCATION "${T4_GHOSTTY_JNILIBS}/${ANDROID_ABI}/libghostty-vt.so"
)

target_include_directories(
  T4Terminal
  PRIVATE "${T4_REPO_ROOT}/native/libghostty-vt/include"
)

target_link_libraries(T4Terminal t4-ghostty-vt log)

# T4Terminal is linked into NitroUIRuntime as a STATIC archive without --whole-archive,
# so lld drops T4TerminalJni.cpp.o because its Java_* JNI exports are only resolved via dlsym.
target_sources(
  NitroUIRuntime
  PRIVATE "${CMAKE_CURRENT_LIST_DIR}/src/main/cpp/T4TerminalJni.cpp"
)
target_include_directories(
  NitroUIRuntime
  PRIVATE "${T4_REPO_ROOT}/native/libghostty-vt/include"
)
target_link_libraries(NitroUIRuntime PRIVATE t4-ghostty-vt log)
