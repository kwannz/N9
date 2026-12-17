#pragma once

#include <react/renderer/components/N9SourceTextSpec/EventEmitters.h>
#include <react/renderer/components/N9SourceTextSpec/Props.h>
#include <react/renderer/components/N9SourceTextSpec/States.h>
#include <react/renderer/components/view/ConcreteViewShadowNode.h>

namespace facebook::react {
extern const char N9SourceTextRunComponentName[];

using N9SourceTextRunShadowNode =
    ConcreteViewShadowNode<N9SourceTextRunComponentName, N9SourceTextRunProps,
                           N9SourceTextRunEventEmitter, N9SourceTextRunState>;
} // namespace facebook::react
