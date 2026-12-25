Pod::Spec.new do |s|
  s.name = 'N9VoiceTranscription'
  s.version = '1.0.0'
  s.summary = 'Local recording conversion for N9 dictation.'
  s.author = 'N9'
  s.homepage = 'https://platform.berserkapi.com/n9/'
  s.platform = :ios, '18.0'
  s.source = { :path => '.' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '*.swift'
  s.frameworks = 'AudioToolbox'
end
