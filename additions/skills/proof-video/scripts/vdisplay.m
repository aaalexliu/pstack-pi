// vdisplay WIDTH HEIGHT: adds a fake monitor with macOS's private CGVirtualDisplay API, the one DeskPad and
// BetterDisplay use, and keeps it until this process ends. Once the monitor is up it prints one JSON line:
// its id, its bounds in global points, `screen`, its index among the active displays (screencapture -D takes
// screen + 1), and `menubar`, the height of the macOS menu bar drawn at its top.
// vdisplay main: prints the same line for the main display and exits, for a VM whose whole screen is the proof's.
#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>

@class CGVirtualDisplay;
@interface CGVirtualDisplayDescriptor : NSObject
@property(retain, nonatomic) dispatch_queue_t queue;
@property(retain, nonatomic) NSString *name;
@property(nonatomic) unsigned int maxPixelsHigh, maxPixelsWide, productID, vendorID, serialNum;
@property(nonatomic) CGSize sizeInMillimeters;
@property(copy, nonatomic) void (^terminationHandler)(id, CGVirtualDisplay *);
@end
@interface CGVirtualDisplayMode : NSObject
- (instancetype)initWithWidth:(unsigned int)width height:(unsigned int)height refreshRate:(double)rate;
@end
@interface CGVirtualDisplaySettings : NSObject
@property(retain, nonatomic) NSArray *modes;
@property(nonatomic) unsigned int hiDPI;
@end
@interface CGVirtualDisplay : NSObject
- (instancetype)initWithDescriptor:(CGVirtualDisplayDescriptor *)descriptor;
- (BOOL)applySettings:(CGVirtualDisplaySettings *)settings;
@property(readonly, nonatomic) unsigned int displayID;
@end

// The menu bar is a Window Server window named "Menubar" at the top of each display.
static int menubar_height(CGRect display) {
  int height = 0;
  CFArrayRef windows = CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly, kCGNullWindowID);
  for (NSDictionary *w in (__bridge NSArray *)windows) {
    if (![w[(id)kCGWindowName] isEqual:@"Menubar"]) continue;
    CGRect r;
    if (!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)w[(id)kCGWindowBounds], &r)) continue;
    if (CGRectContainsPoint(display, CGPointMake(CGRectGetMidX(r), CGRectGetMinY(r)))) height = (int)r.size.height;
  }
  if (windows) CFRelease(windows);
  return height;
}

static void print_display(CGDirectDisplayID id) {
  CGDirectDisplayID ids[32];
  uint32_t count = 0, screen = 0;
  CGGetActiveDisplayList(32, ids, &count);
  while (screen < count && ids[screen] != id) screen++;
  if (screen == count) {
    fprintf(stderr, "vdisplay: display %u is not among the active displays\n", id);
    exit(1);
  }
  CGRect b = CGDisplayBounds(id);
  printf("{\"id\": %u, \"x\": %d, \"y\": %d, \"w\": %d, \"h\": %d, \"screen\": %u, \"menubar\": %d}\n", id,
         (int)b.origin.x, (int)b.origin.y, (int)b.size.width, (int)b.size.height, screen, menubar_height(b));
  fflush(stdout);
}

int main(int argc, char **argv) {
  @autoreleasepool {
    if (argc > 1 && strcmp(argv[1], "main") == 0) {
      print_display(CGMainDisplayID());
      return 0;
    }
    unsigned width = argc > 1 ? atoi(argv[1]) : 1440, height = argc > 2 ? atoi(argv[2]) : 900;
    CGVirtualDisplayDescriptor *descriptor = [CGVirtualDisplayDescriptor new];
    descriptor.queue = dispatch_get_main_queue();
    descriptor.name = @"proof-video";
    descriptor.maxPixelsWide = width;
    descriptor.maxPixelsHigh = height;
    descriptor.sizeInMillimeters = CGSizeMake(width * 0.26, height * 0.26);
    descriptor.vendorID = 0xA9E7;
    descriptor.productID = 0x1;
    descriptor.serialNum = getpid();
    descriptor.terminationHandler = ^(id a, CGVirtualDisplay *b) { exit(0); };
    CGVirtualDisplay *display = [[CGVirtualDisplay alloc] initWithDescriptor:descriptor];
    CGVirtualDisplaySettings *settings = [CGVirtualDisplaySettings new];
    settings.hiDPI = 0;
    settings.modes = @[ [[CGVirtualDisplayMode alloc] initWithWidth:width height:height refreshRate:30] ];
    if (!display || ![display applySettings:settings]) {
      fprintf(stderr, "vdisplay: macOS refused to add the fake monitor\n");
      return 1;
    }
    // macOS adds the monitor and its menu bar a moment after applySettings returns.
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
      print_display(display.displayID);
    });
    dispatch_main();
  }
}
