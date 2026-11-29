const vscode = require("vscode");

class SessionsProvider {
  constructor() {
    this._onDidChangeTreeData = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChangeTreeData.event;
  }
  refresh() { this._onDidChangeTreeData.fire(); }
  getTreeItem(element) { return element; }
  getChildren(element) {
    if (element) return [];
    return [
      new vscode.TreeItem("No active session", vscode.TreeItemCollapsibleState.None),
      new vscode.TreeItem("Start a session to invite collaborators", vscode.TreeItemCollapsibleState.None)
    ];
  }
}

class ParticipantsProvider {
  getTreeItem(element) { return element; }
  getChildren() {
    return [new vscode.TreeItem("Participants appear when connected", vscode.TreeItemCollapsibleState.None)];
  }
}

function activate(context) {
  const sessions = new SessionsProvider();
  const sessionsView = vscode.window.createTreeView("collaborationPlatform.sessions", { treeDataProvider: sessions });
  const participantsView = vscode.window.createTreeView("collaborationPlatform.participants", { treeDataProvider: new ParticipantsProvider() });
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.text = "$(radio-tower) Collaboration: Offline";
  status.tooltip = "Collaboration Platform — local server not connected";
  status.command = "collaborationPlatform.startSession";
  status.show();

  context.subscriptions.push(
    sessionsView, participantsView, status,
    vscode.commands.registerCommand("collaborationPlatform.startSession", async () => {
      const config = vscode.workspace.getConfiguration("collaborationPlatform");
      const configured = config.get("displayName");
      const name = configured || await vscode.window.showInputBox({
        prompt: "How should collaborators see your name?",
        placeHolder: "Your display name",
        validateInput: value => value.trim().length < 2 ? "Enter at least 2 characters." : undefined
      });
      if (!name) return;
      void vscode.window.showInformationMessage("Your display name is ready. Live session creation will be enabled after realtime transport integration.");
    }),
    vscode.commands.registerCommand("collaborationPlatform.joinSession", async () => {
      const invite = await vscode.window.showInputBox({ prompt: "Paste the session invitation", placeHolder: "Invitation link or token", ignoreFocusOut: true });
      if (!invite) return;
      void vscode.window.showInformationMessage("Invitation received. Joining will be enabled after realtime transport integration.");
    }),
    vscode.commands.registerCommand("collaborationPlatform.refresh", () => {
      sessions.refresh();
      void vscode.window.showInformationMessage("Collaboration view refreshed.");
    }),
    vscode.commands.registerCommand("collaborationPlatform.openSettings", () => {
      void vscode.commands.executeCommand("workbench.action.openSettings", "collaborationPlatform");
    })
  );
}

function deactivate() {}
module.exports = { activate, deactivate };