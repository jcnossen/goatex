#pragma once

#include <filesystem>
#include <map>
#include <string>

class wxWindow;
class wxStyledTextCtrl;
struct Project;

bool addReference(wxWindow* parent, Project& project, const std::filesystem::path& file,
                  wxStyledTextCtrl& source, std::map<std::filesystem::path, std::string>& queued);
