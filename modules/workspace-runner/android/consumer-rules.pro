# Both the development APK and the Play feature load the engine by name.
-keep class expo.modules.workspacerunner.WorkspaceV8 { *; }
-keep class expo.modules.workspacerunner.WorkspaceFiles { public *; }
-keep class expo.modules.workspacerunner.WorkspaceV8$Bridge { *; }
-keepattributes RuntimeVisibleAnnotations
