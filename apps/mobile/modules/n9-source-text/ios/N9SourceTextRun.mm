#import "N9SourceTextRun.h"
#import <React/RCTFabricComponentsPlugins.h>
#import "N9SourceTextRunComponentDescriptor.h"
#import <react/renderer/components/N9SourceTextSpec/Props.h>
#import <react/renderer/components/N9SourceTextSpec/RCTComponentViewHelpers.h>

using namespace facebook::react;

@interface N9SourceTextRun () <RCTN9SourceTextRunViewProtocol>

@end

@implementation N9SourceTextRun {
  NSString *_text;
}

+ (ComponentDescriptorProvider)componentDescriptorProvider {
  return concreteComponentDescriptorProvider<
      N9SourceTextRunComponentDescriptor>();
}

- (instancetype)initWithFrame:(CGRect)frame {
  if (self = [super initWithFrame:frame]) {
    static const auto defaultProps =
        std::make_shared<const N9SourceTextRunProps>();
    _props = defaultProps;
  }
  return self;
}

- (void)updateProps:(Props::Shared const &)props
           oldProps:(Props::Shared const &)oldProps {
  const auto &oldViewProps =
      *std::static_pointer_cast<N9SourceTextRunProps const>(_props);
  const auto &newViewProps =
      *std::static_pointer_cast<N9SourceTextRunProps const>(props);

  if (newViewProps.text != oldViewProps.text) {
    NSString *text = [NSString stringWithUTF8String:newViewProps.text.c_str()];
    _text = text;
  }

  [super updateProps:props oldProps:oldProps];
}

+ (BOOL)shouldBeRecycled {
  return NO;
}

Class<RCTComponentViewProtocol> N9SourceTextRunCls(void) {
  return N9SourceTextRun.class;
}

@end
