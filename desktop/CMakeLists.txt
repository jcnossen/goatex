cmake_minimum_required(VERSION 3.18)
project(goatex_desktop LANGUAGES CXX)
find_package(wxWidgets 3.2 REQUIRED COMPONENTS stc core base)
include(${wxWidgets_USE_FILE})
find_package(Freetype REQUIRED)
add_executable(goatex-desktop WIN32 src/main.cpp src/edit.cpp src/elements.cpp src/page.cpp src/project.cpp
    src/figures.cpp src/references.cpp src/import.cpp src/remote.cpp src/comments.cpp src/comment_card.cpp src/navigation.cpp src/mcp.cpp src/launch.cpp src/preamble.cpp src/resident.cpp src/start_page.cpp)
if(WIN32)
  enable_language(RC)
  target_sources(goatex-desktop PRIVATE assets/goatex.rc)
  target_include_directories(goatex-desktop PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}/assets")
endif()
target_compile_features(goatex-desktop PRIVATE cxx_std_17)
find_package(Threads REQUIRED)
target_link_libraries(goatex-desktop PRIVATE ${wxWidgets_LIBRARIES} Freetype::Freetype Threads::Threads)
if(WIN32)
  target_link_libraries(goatex-desktop PRIVATE ws2_32 bcrypt)
endif()
set(GOATEX_WEB_PREVIEW "" CACHE FILEPATH "GOATeX web app/preview.js to test editing behavior against")
if(GOATEX_WEB_PREVIEW)
  get_filename_component(GOATEX_WEB_PREVIEW "${GOATEX_WEB_PREVIEW}" ABSOLUTE)
  if(NOT EXISTS "${GOATEX_WEB_PREVIEW}")
    message(FATAL_ERROR "Cannot read GOATEX_WEB_PREVIEW at ${GOATEX_WEB_PREVIEW}")
  endif()
  find_program(GOATEX_TEST_NODE node REQUIRED)
  add_executable(goatex-edit-driver EXCLUDE_FROM_ALL tools/review/edit-driver.cpp src/edit.cpp src/elements.cpp)
  target_include_directories(goatex-edit-driver PRIVATE src)
  target_compile_features(goatex-edit-driver PRIVATE cxx_std_17)
  add_custom_target(check-edit-parity
    COMMAND "${GOATEX_TEST_NODE}" tools/review/sync-commands.cjs "${GOATEX_WEB_PREVIEW}" --check
    COMMAND "${GOATEX_TEST_NODE}" tools/review/edit-conformance.cjs "${GOATEX_WEB_PREVIEW}"
            "$<TARGET_FILE:goatex-edit-driver>" --sweep "--out=${CMAKE_CURRENT_BINARY_DIR}/edit-conformance.json"
    DEPENDS goatex-edit-driver
    WORKING_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}" VERBATIM)
endif()
if(MINGW)
  target_link_options(goatex-desktop PRIVATE -static)
endif()

if(CMAKE_SYSTEM_NAME STREQUAL "Linux")
  target_link_libraries(goatex-desktop PRIVATE ${CMAKE_DL_LIBS})
  set_target_properties(goatex-desktop PROPERTIES BUILD_WITH_INSTALL_RPATH TRUE INSTALL_RPATH "$ORIGIN/lib")
endif()

add_custom_command(TARGET goatex-desktop POST_BUILD
  COMMAND ${CMAKE_COMMAND} -E copy_directory
    "${CMAKE_CURRENT_SOURCE_DIR}/assets/templates" "$<TARGET_FILE_DIR:goatex-desktop>/templates"
  COMMAND ${CMAKE_COMMAND} -E copy_if_different
    "${CMAKE_CURRENT_SOURCE_DIR}/assets/goat.png" "$<TARGET_FILE_DIR:goatex-desktop>/goat.png")
