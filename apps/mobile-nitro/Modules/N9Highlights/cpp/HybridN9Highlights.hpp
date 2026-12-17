#pragma once

#include <N9Highlights/HybridN9HighlightsSpec.hpp>

namespace margelo::nitro::app::n9highlights {

class HybridN9Highlights : public HybridN9HighlightsSpec {
public:
  HybridN9Highlights() = default;

  std::optional<ArrayBuffer> tokenize(const std::string& source, double language) override;
};

} // namespace margelo::nitro::app::n9highlights
