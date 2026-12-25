require 'json'

package = JSON.parse(File.read(File.join(__dir__, 'package.json')))

Pod::Spec.new do |s|
  s.name = 'N9TerminalNative'
  s.version = package['version']
  s.summary = 'Native terminal surface for N9 mobile.'
  s.description = 'Native terminal surface bridge used by the N9 React Native app.'
  s.homepage = 'https://platform.berserkapi.com/n9/'
  s.license = { :type => 'UNLICENSED' }
  s.author = { 'N9' => 'https://github.com/kwannz/N9' }
  s.platforms = { :ios => '16.1' }
  s.source = { :path => '.' }
  s.source_files = 'ios/**/*.{h,m,mm,swift}'
  s.vendored_frameworks = 'Vendor/libghostty-vt/ghostty-vt.xcframework'
  # libghostty-vt has no x86_64 simulator slice, so a simulator build for every
  # architecture (EAS's generic destination) fails to resolve it.
  s.pod_target_xcconfig = { 'EXCLUDED_ARCHS[sdk=iphonesimulator*]' => 'x86_64' }
  s.user_target_xcconfig = { 'EXCLUDED_ARCHS[sdk=iphonesimulator*]' => 'x86_64' }
  s.frameworks = 'UIKit'
  s.swift_version = '5.9'
  s.dependency 'ExpoModulesCore'
end
