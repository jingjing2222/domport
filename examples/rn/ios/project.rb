# Generate an isolated project. All compilation uses the checkout's SDK and view sources.
require 'xcodeproj'
require 'pathname'

out, artifacts, bundle_id, sample, sha = ARGV
root = File.expand_path('../../..', __dir__)
project = Xcodeproj::Project.new(File.join(out, 'DomportRN.xcodeproj'))
app = project.new_target(:application, 'DomportRN', :ios, '16.0')
tests = project.new_target(:ui_test_bundle, 'DomportRNUITests', :ios, '16.0')
tests.add_dependency(app)

def ref(project, path)
  project.main_group.new_file(File.expand_path(path))
end

slices = Dir.glob(File.join(artifacts, '**', 'ios-arm64_x86_64-simulator', '*.framework')).sort
raise 'Incomplete RN frameworks' unless slices.map { |p| File.basename(p) }.sort ==
  %w[React.framework ReactNativeDependencies.framework hermesvm.framework]
headers = File.join(artifacts, 'ReactNativeHeaders.xcframework', 'ios-arm64_x86_64-simulator', 'Headers')
core = File.join(out, 'DomportCore.xcframework', 'ios-arm64-simulator')

embed = app.new_copy_files_build_phase('Embed React Native')
embed.dst_subfolder_spec = '10'
slices.each do |slice|
  framework = ref(project, slice)
  app.frameworks_build_phase.add_file_reference(framework)
  embed.add_file_reference(framework).settings = { 'ATTRIBUTES' => %w[CodeSignOnCopy RemoveHeadersOnCopy] }
end
app.frameworks_build_phase.add_file_reference(ref(project, File.join(core, 'libdomport.a')))
%w[Host Runtime Extensions Text Images Scroll Editing Accessibility Remote AppSource Recovery].each do |feature|
  Dir.glob(File.join(root, 'platforms/ios', feature, '**/*.swift')).sort.each do |file|
    app.source_build_phase.add_file_reference(ref(project, file))
  end
end
Dir.glob(File.join(root, 'packages/react-native/ios/*.{swift,m}')).sort.each do |file|
  app.source_build_phase.add_file_reference(ref(project, file))
end
%w[AppDelegate.m Evidence.swift].each do |file|
  app.source_build_phase.add_file_reference(ref(project, File.join(__dir__, file)))
end
resources = %w[main.jsbundle input.json]
if sample == 'recovery'
  resources += %w[registration.json bundled.dpk]
  %w[integrations/ota/ios/RegisteredApps.swift tests/ota/activation/ios/RecoveryProbe.swift].each do |source|
    app.source_build_phase.add_file_reference(ref(project, File.join(root, source)))
  end
end
resources.each do |file|
  app.resources_build_phase.add_file_reference(ref(project, File.join(out, 'assets', file)))
end
suite = sample == 'recovery' ? 'tests/ota/activation/ios/RecoveryUITests.swift' : 'tests/cli/RNUITests.swift'
tests.source_build_phase.add_file_reference(ref(project, File.join(root, suite)))

[app, tests].each do |target|
  target.build_configurations.each do |config|
    settings = config.build_settings
    settings['PRODUCT_BUNDLE_IDENTIFIER'] = bundle_id + (target == app ? '' : '.tests')
    settings['GENERATE_INFOPLIST_FILE'] = 'YES'
    settings['SWIFT_VERSION'] = '6.0'
    settings['IPHONEOS_DEPLOYMENT_TARGET'] = '16.0'
    settings['TARGETED_DEVICE_FAMILY'] = '1'
    settings['CODE_SIGNING_ALLOWED'] = 'YES'
    settings['CURRENT_PROJECT_VERSION'] = '1'
    settings['MARKETING_VERSION'] = '0.1.0'
    if target == tests
      settings['TEST_TARGET_NAME'] = app.name
      settings['SWIFT_ACTIVE_COMPILATION_CONDITIONS'] = '$(inherited) DP_STANDARD' if sample == 'standard'
    else
      settings['SWIFT_ACTIVE_COMPILATION_CONDITIONS'] = '$(inherited) DP_RECOVERY' if sample == 'recovery'
      settings['INFOPLIST_KEY_UILaunchScreen_Generation'] = 'YES'
      settings['INFOPLIST_KEY_DOMPORT_BUILD_SHA'] = sha
      settings['CLANG_ENABLE_MODULES'] = 'YES'
      settings['HEADER_SEARCH_PATHS'] = ['$(inherited)', '"' + headers + '"']
      settings['LIBRARY_SEARCH_PATHS'] = ['$(inherited)', '"' + core + '"']
      settings['SWIFT_INCLUDE_PATHS'] = ['$(inherited)', '"' + File.join(core, 'Headers') + '"']
      settings['FRAMEWORK_SEARCH_PATHS'] = ['$(inherited)'] + slices.map { |p| '"' + File.dirname(p) + '"' }
      settings['LD_RUNPATH_SEARCH_PATHS'] = ['$(inherited)', '@executable_path/Frameworks']
      settings['OTHER_LDFLAGS'] = ['$(inherited)', '-ObjC', '-lc++', '-lz']
    end
  end
end
project.save
scheme = Xcodeproj::XCScheme.new
scheme.configure_with_targets(app, tests)
scheme.save_as(project.path, 'DomportRN', true)
