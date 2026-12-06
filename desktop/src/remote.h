#pragma once
#include "project.h"

class wxWindow;

fs::path openRepository(wxWindow* parent, const fs::path& defaultParent);
Command syncRepository(wxWindow* parent, const fs::path& folder, bool push);
