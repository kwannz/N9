#include <fbjni/fbjni.h>
#include <jni.h>

#include "n9highlightsOnLoad.hpp"

JNIEXPORT jint JNICALL JNI_OnLoad(JavaVM* vm, void*) {
  return facebook::jni::initialize(vm, [] { margelo::nitro::n9highlights::registerAllNatives(); });
}
