#pragma once

#include "HybridT4HighlightsSpec.hpp"

namespace margelo::nitro::t4highlights {

class HybridT4Highlights : public HybridT4HighlightsSpec {
public:
  HybridT4Highlights() : HybridObject(TAG) {}

  std::optional<std::shared_ptr<ArrayBuffer>> tokenize(SourceText source,
                                                       double language) override;
};

} // namespace margelo::nitro::t4highlights
