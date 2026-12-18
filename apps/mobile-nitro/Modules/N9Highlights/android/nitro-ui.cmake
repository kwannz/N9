set(N9H_LEXER "${CMAKE_CURRENT_LIST_DIR}/../lexer")

add_library(N9HighlightsLexer STATIC
  "${N9H_LEXER}/n9_highlights.c"
  "${N9H_LEXER}/Vendor/highlights/highlights.c"
  "${N9H_LEXER}/Vendor/wasm2c/wasm-rt-impl.c"
  "${N9H_LEXER}/Vendor/wasm2c/wasm-rt-mem-impl.c"
)

set_target_properties(N9HighlightsLexer PROPERTIES
  C_STANDARD 99
  C_EXTENSIONS ON
)

target_include_directories(N9HighlightsLexer
  PUBLIC "${N9H_LEXER}/include"
  PRIVATE
    "${N9H_LEXER}"
    "${N9H_LEXER}/Vendor"
    "${N9H_LEXER}/Vendor/highlights"
    "${N9H_LEXER}/Vendor/wasm2c"
)

# Plain malloc memory with explicit bounds checks: no guard-page signal handlers competing with ART.
target_compile_definitions(N9HighlightsLexer PRIVATE
  WASM_RT_USE_MMAP=0
  WASM_RT_MEMCHECK_BOUNDS_CHECK=1
  WASM_RT_SKIP_SIGNAL_RECOVERY=1
)

# Generated lexers are several times slower unoptimized, so Debug builds use -O2 too.
target_compile_options(N9HighlightsLexer PRIVATE -O2)

target_link_libraries(N9Highlights N9HighlightsLexer)
