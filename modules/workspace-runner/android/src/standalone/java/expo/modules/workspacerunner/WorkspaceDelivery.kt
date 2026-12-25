package expo.modules.workspacerunner

import android.app.Activity
import android.content.Context

internal object WorkspaceDelivery {
  fun available(): Boolean = false
  fun load(context: Context, activity: Activity?, install: Boolean): ClassLoader = error("Unavailable channel")
}
