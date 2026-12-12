#pragma once
// Opening GOATeX on a file, as Explorer does for a double-clicked .tex file.
#include "project.h"
#include <optional>

struct Launch { fs::path folder, file; };
// The folder the file is in, and the file relative to it. When that folder has
// no main document (\documentclass) but lies in a Git repository, the
// repository's top folder instead, so an included chapter typesets with its paper.
Launch launchTarget(const fs::path& file);
// A folder outside Git with very many files or bytes: the project mirror would copy them all.
bool largeFolder(const fs::path& folder);

// Windows: offer the file to the running GOATeX windows. True when one of them
// has its project open and shows it; false to open a window of our own.
bool handOff(const fs::path& file);
// Mark a frame as one that takes handed-off files.
void acceptHandOffs(void* hwnd);
// The file in a hand-off message (WM_COPYDATA), if it is one.
std::optional<fs::path> handOffMessage(unsigned message, long long lParam);
