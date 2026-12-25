package expo.modules.workspacerunner

import android.app.Activity
import android.content.Context

internal object WorkspaceDelivery {
  val host: String? = null
  fun load(context: Context, activity: Activity?, install: Boolean): ClassLoader = error("Unavailable channel")
}
