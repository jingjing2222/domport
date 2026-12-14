#import <UIKit/UIKit.h>
#import <React_RCTAppDelegate/RCTDefaultReactNativeFactoryDelegate.h>
#import <React_RCTAppDelegate/RCTDependencyProvider.h>

@interface DPRNExample : NSObject
+ (void)configure;
@end

// The only additional dependency is the linked DomportDocument view manager.
@interface Dependencies : NSObject <RCTDependencyProvider>
@end

@implementation Dependencies
- (NSArray *)imageURLLoaderClassNames { return @[]; }
- (NSArray *)imageDataDecoderClassNames { return @[]; }
- (NSArray *)URLRequestHandlerClassNames { return @[]; }
- (NSArray *)unstableModulesRequiringMainQueueSetup { return @[]; }
- (NSDictionary *)thirdPartyFabricComponents { return @{}; }
- (NSDictionary *)moduleProviders { return @{}; }
@end

@interface AppDelegate : RCTDefaultReactNativeFactoryDelegate <UIApplicationDelegate>
@property (strong, nonatomic) UIWindow *window;
@property (strong, nonatomic) RCTReactNativeFactory *factory;
@end

@implementation AppDelegate
- (NSURL *)bundleURL {
  return [NSBundle.mainBundle URLForResource:@"main" withExtension:@"jsbundle"];
}
- (BOOL)application:(UIApplication *)application didFinishLaunchingWithOptions:(NSDictionary *)options {
  [DPRNExample configure];
  self.dependencyProvider = [Dependencies new];
  self.factory = [[RCTReactNativeFactory alloc] initWithDelegate:self];
  self.window = [[UIWindow alloc] initWithFrame:UIScreen.mainScreen.bounds];
  NSURL *input = [NSBundle.mainBundle URLForResource:@"input" withExtension:@"json"];
  NSString *source = [NSString stringWithContentsOfURL:input encoding:NSUTF8StringEncoding error:NULL];
  [self.factory startReactNativeWithModuleName:@"DomportExample"
                                     inWindow:self.window
                            initialProperties:@{ @"inputJSON": source }
                                launchOptions:options];
  return YES;
}
@end

int main(int argc, char *argv[]) {
  @autoreleasepool {
    return UIApplicationMain(argc, argv, nil, NSStringFromClass([AppDelegate class]));
  }
}
