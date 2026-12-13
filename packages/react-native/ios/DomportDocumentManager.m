#import <React/RCTViewManager.h>
#import <UIKit/UIKit.h>

// The Swift view is linked alongside this manager in the embedding target.
@interface DPRNDocument : UIView
@end

@interface DomportDocumentManager : RCTViewManager
@end

@implementation DomportDocumentManager
RCT_EXPORT_MODULE(DomportDocument)
RCT_EXPORT_VIEW_PROPERTY(request, NSDictionary)
RCT_EXPORT_VIEW_PROPERTY(onHostEvent, RCTDirectEventBlock)
+ (BOOL)requiresMainQueueSetup { return YES; }
- (UIView *)view { return [[DPRNDocument alloc] initWithFrame:CGRectZero]; }
@end
