Pod::Spec.new do |s|
  s.name = 'N9WebSocket'
  s.version = '1.0.0'
  s.summary = 'WebSocket client with permessage-deflate for N9 mobile.'
  s.description = 'React Native ships SocketRocket on iOS, which never negotiates compression. This module dials the N9 server through URLSessionWebSocketTask, which offers permessage-deflate on its own.'
  s.author = 'N9'
  s.homepage = 'https://platform.berserkapi.com/n9/'
  s.platform = :ios, '18.0'
  s.source = { :path => '.' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '*.swift'
end
