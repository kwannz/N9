#import <React/RCTUIManager.h>
#import <React/RCTViewManager.h>

@interface N9SourceTextManager : RCTViewManager
@end

@implementation N9SourceTextManager

RCT_EXPORT_MODULE(N9SourceText)

- (UIView *)view {
  return [[UIView alloc] init];
}

@end

@interface N9SourceTextRunManager : RCTViewManager
@end

@implementation N9SourceTextRunManager

RCT_EXPORT_MODULE(N9SourceTextRun)

- (UIView *)view {
  return nil;
}

@end
