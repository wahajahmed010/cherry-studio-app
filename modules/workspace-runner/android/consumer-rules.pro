# The optional Play split is loaded only after a signed channel supplies runtime pins.
-keep class expo.modules.workspacerunner.WorkspaceV8 { *; }
-keep class expo.modules.workspacerunner.WorkspaceFiles { public *; }
-keep class expo.modules.workspacerunner.WorkspaceV8$Bridge { *; }
-keepattributes RuntimeVisibleAnnotations
