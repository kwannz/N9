set(N9_REPO_ROOT "${CMAKE_CURRENT_LIST_DIR}/../../../../..")
set(N9_GHOSTTY_JNILIBS "${N9_REPO_ROOT}/apps/mobile/modules/n9-terminal/android/src/main/jniLibs")

add_library(n9-ghostty-vt SHARED IMPORTED)
set_target_properties(
  n9-ghostty-vt
  PROPERTIES IMPORTED_LOCATION "${N9_GHOSTTY_JNILIBS}/${ANDROID_ABI}/libghostty-vt.so"
)

target_include_directories(
  N9Terminal
  PRIVATE "${N9_REPO_ROOT}/native/libghostty-vt/include"
)

target_link_libraries(N9Terminal n9-ghostty-vt log)

# N9Terminal is linked into NitroUIRuntime as a STATIC archive without --whole-archive,
# so lld drops N9TerminalJni.cpp.o because its Java_* JNI exports are only resolved via dlsym.
target_sources(
  NitroUIRuntime
  PRIVATE "${CMAKE_CURRENT_LIST_DIR}/src/main/cpp/N9TerminalJni.cpp"
)
target_include_directories(
  NitroUIRuntime
  PRIVATE "${N9_REPO_ROOT}/native/libghostty-vt/include"
)
target_link_libraries(NitroUIRuntime PRIVATE n9-ghostty-vt log)
