package expo.modules.workspacerunner

import android.app.Activity
import android.content.Context

internal object WorkspaceDelivery {
  const val host = "android-v8"

  fun load(context: Context, activity: Activity?, install: Boolean): ClassLoader =
    context.applicationContext.classLoader
}
