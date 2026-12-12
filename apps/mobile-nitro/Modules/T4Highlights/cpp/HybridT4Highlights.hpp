#pragma once

#include <T4Highlights/HybridT4HighlightsSpec.hpp>

namespace margelo::nitro::app::t4highlights {

class HybridT4Highlights : public HybridT4HighlightsSpec {
public:
  HybridT4Highlights() = default;

  std::optional<ArrayBuffer> tokenize(const std::string& source, double language) override;
};

} // namespace margelo::nitro::app::t4highlights
