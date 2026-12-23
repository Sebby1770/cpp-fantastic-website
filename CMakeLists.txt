cmake_minimum_required(VERSION 3.16)
project(cpp_fantastic_website VERSION 5.0.0 LANGUAGES CXX)

if(NOT CMAKE_BUILD_TYPE AND NOT CMAKE_CONFIGURATION_TYPES)
  set(CMAKE_BUILD_TYPE Release)
endif()
set(ASTER_SANITIZE "" CACHE STRING "Sanitizers to build with, for example address,undefined or thread")
find_package(Threads REQUIRED)

add_library(aster INTERFACE)
target_include_directories(aster INTERFACE src)
target_compile_features(aster INTERFACE cxx_std_17)
# -ffp-contract=off keeps a * b + c rounding twice, exactly as WebAssembly does. Shared wells depend on it.
target_compile_options(aster INTERFACE -Wall -Wextra -Wpedantic -Wshadow -ffp-contract=off)
target_link_libraries(aster INTERFACE Threads::Threads)
if(ASTER_SANITIZE)
  target_compile_options(aster INTERFACE -g -O2 -fno-omit-frame-pointer -fsanitize=${ASTER_SANITIZE} -fno-sanitize-recover=all)
  target_link_options(aster INTERFACE -fsanitize=${ASTER_SANITIZE})
  if(ASTER_SANITIZE MATCHES "thread" AND CMAKE_CXX_COMPILER_ID MATCHES "Clang")
    target_compile_options(aster INTERFACE -fsanitize-ignorelist=${CMAKE_SOURCE_DIR}/tools/tsan-ignore.txt)
  endif()
endif()

foreach(target IN ITEMS cpp_fantastic_website:src/main.cpp aster_unit_tests:tests/unit_tests.cpp
                        engine_probe:tests/engine_probe.cpp codec_probe:tests/codec_probe.cpp)
  string(REPLACE ":" ";" pair ${target})
  list(GET pair 0 name)
  list(GET pair 1 source)
  add_executable(${name} ${source})
  target_link_libraries(${name} PRIVATE aster)
  set_target_properties(${name} PROPERTIES CXX_EXTENSIONS OFF)
endforeach()

install(TARGETS cpp_fantastic_website DESTINATION bin)
install(DIRECTORY public DESTINATION bin)

# ctest runs everything: the C++ unit tests, then the Node tests against the binaries just built. Node 22 is enough;
# there is nothing to npm install.
enable_testing()
add_test(NAME unit COMMAND aster_unit_tests)
find_program(NODE_EXECUTABLE node)
if(NODE_EXECUTABLE)
  foreach(suite IN ITEMS parity codec server well browser)
    add_test(NAME ${suite} COMMAND ${NODE_EXECUTABLE} --test --test-force-exit --test-timeout=240000 ${CMAKE_SOURCE_DIR}/tests/${suite}.test.mjs)
    set_tests_properties(${suite} PROPERTIES TIMEOUT 300 ENVIRONMENT
      "ASTER_SERVER=$<TARGET_FILE:cpp_fantastic_website>;ASTER_PROBE=$<TARGET_FILE:engine_probe>;ASTER_CODEC_PROBE=$<TARGET_FILE:codec_probe>")
  endforeach()
  set_tests_properties(browser PROPERTIES RUN_SERIAL TRUE) # it draws with the processor, so give it all of it
endif()
