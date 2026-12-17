#pragma once

#include "HybridN9HighlightsSpec.hpp"

namespace margelo::nitro::n9highlights {

class HybridN9Highlights : public HybridN9HighlightsSpec {
public:
  HybridN9Highlights() : HybridObject(TAG) {}

  std::optional<std::shared_ptr<ArrayBuffer>> tokenize(SourceText source,
                                                       double language) override;
};

} // namespace margelo::nitro::n9highlights
