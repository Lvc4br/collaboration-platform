import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { EventEmitter } from "node:events";

export class LocalCapabilityBroker extends EventEmitter {
  #authority;
  #agent;
  #hostParticipantId;
  #knownGrants = new Map();
  #stopped = false;
  #stoppedReason = null;

  constructor({ authority, agent, hostParticipantId }) {
    super();
    if (!authority || typeof authority.requestGrant !== "function" ||
        typeof authority.authorize !== "function" ||
        typeof authority.getActiveGrants !== "function") {
      throw new TypeError("A LocalCapabilityAuthority instance is required.");
    }
    if (!agent || typeof agent.registerGrant !== "function" ||
        typeof agent.authorize !== "function" ||
        typeof agent.revokeGrant !== "function" ||
        typeof agent.emergencyStop !== "function") {
      throw new TypeError("A connected LocalAgentClient is required.");
    }
    if (typeof hostParticipantId !== "string" || hostParticipantId.length === 0) {
      throw new TypeError("hostParticipantId is required.");
    }
    this.#authority = authority;
    this.#agent = agent;
    this.#hostParticipantId = hostParticipantId;
    this.#agent.on?.("agentError", () => {
      this.#forceStop();
    });
    this.#agent.on?.("exit", () => {
      this.#forceStop();
    });
    this.#agent.on?.("terminalOutput", (event) => {
      this.#forwardTerminalEvent("terminalOutput", event);
    });
    this.#agent.on?.("terminalExit", (event) => {
      this.#forwardTerminalEvent("terminalExit", event);
    });
    this.#agent.on?.("terminalError", (event) => {
      this.#forwardTerminalEvent("terminalError", event);
    });
  }

  #forwardTerminalEvent(eventName, event) {
    if (this.#stopped) return;
    const grant = this.#knownGrants.get(event.grantId);
    if (!grant) return;
    this.#authority.authorize({
      grantId: event.grantId,
      participantId: event.recipientParticipantId,
      capability: "terminal.session",
      resourceId: grant.resourceId,
      action: "readOutput"
    }).then(() => {
      const stillActive = this.#authority.getActiveGrants().some((activeGrant) =>
        activeGrant.id === event.grantId &&
        activeGrant.granteeParticipantId === event.recipientParticipantId &&
        activeGrant.capability === "terminal.session" &&
        Date.parse(activeGrant.expiresAt) > Date.now()
      );
      if (!this.#stopped && stillActive && this.#knownGrants.get(event.grantId) === grant) {
        this.emit(eventName, event);
      }
    }).catch(() => {
      this.revokeGrant(event.grantId).catch(() => this.#forceStop());
    });
  }

  #assertAvailable() {
    if (this.#stopped) {
      const error = new Error("Local capability broker is stopped.");
      error.code = this.#stoppedReason ?? "BROKER_STOPPED";
      throw error;
    }
    if (this.#agent.ready === false) {
      this.#forceStop();
      const error = new Error("Local agent is unavailable; all local grants were revoked.");
      error.code = "AGENT_UNAVAILABLE";
      throw error;
    }
  }

  #forceStop() {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#stoppedReason = "AGENT_UNAVAILABLE";
    try {
      this.#authority.revokeSession({
        actorParticipantId: this.#hostParticipantId,
        reasonCode: "host-revoked"
      });
    } catch {}
    this.#knownGrants.clear();
    this.#agent.forceTerminate?.();
    this.emit("stopped", { reasonCode: "agent-unavailable" });
  }

  async requestGrant(request) {
    this.#assertAvailable();
    const grant = await this.#authority.requestGrant(request);
    let registrationStarted = false;
    try {
      // Approval can involve an asynchronous local consent prompt. The agent
      // may exit, or the broker may be stopped, while that prompt is pending.
      this.#assertAvailable();
      const activeBeforeRegistration = this.#authority.getActiveGrants().some((activeGrant) =>
        activeGrant.id === grant.id &&
        activeGrant.granteeParticipantId === grant.granteeParticipantId &&
        activeGrant.capability === grant.capability &&
        activeGrant.resourceId === grant.resourceId &&
        activeGrant.actions.length === grant.actions.length &&
        grant.actions.every((action) => activeGrant.actions.includes(action)) &&
        Date.parse(activeGrant.expiresAt) > Date.now()
      );
      if (!activeBeforeRegistration) {
        const error = new Error("Capability grant is no longer active after approval.");
        error.code = "GRANT_INACTIVE";
        throw error;
      }

      registrationStarted = true;
      await this.#agent.registerGrant(grant);
      this.#assertAvailable();
      const activeAfterRegistration = this.#authority.getActiveGrants().some((activeGrant) =>
        activeGrant.id === grant.id &&
        activeGrant.granteeParticipantId === grant.granteeParticipantId &&
        activeGrant.capability === grant.capability &&
        activeGrant.resourceId === grant.resourceId &&
        activeGrant.actions.length === grant.actions.length &&
        grant.actions.every((action) => activeGrant.actions.includes(action)) &&
        Date.parse(activeGrant.expiresAt) > Date.now()
      );
      if (!activeAfterRegistration) {
        const error = new Error("Capability grant was revoked while agent registration was pending.");
        error.code = "GRANT_INACTIVE";
        throw error;
      }
      this.#knownGrants.set(grant.id, grant);
      return grant;
    } catch (error) {
      try {
        this.#authority.revoke({
          grantId: grant.id,
          actorParticipantId: this.#hostParticipantId,
          reasonCode: "host-revoked"
        });
      } catch {}
      if (registrationStarted) {
        try {
          await this.#agent.revokeGrant(grant.id);
        } catch {
          this.#forceStop();
        }
      }
      throw error;
    }
  }

  async authorize(request) {
    this.#assertAvailable();
    try {
      await this.#authority.authorize(request);
    } catch (error) {
      if (["ROLE_NOT_ALLOWED", "GRANT_EXPIRED", "GRANT_INACTIVE"].includes(error?.code)) {
        await this.revokeGrant(request.grantId).catch(() => this.#forceStop());
      }
      throw error;
    }
    try {
      const authorized = await this.#agent.authorize(request);
      this.#assertAvailable();
      const stillActive = this.#authority.getActiveGrants().some((grant) =>
        grant.id === request.grantId &&
        grant.granteeParticipantId === request.participantId &&
        grant.capability === request.capability &&
        grant.resourceId === request.resourceId &&
        grant.actions.includes(request.action) &&
        Date.parse(grant.expiresAt) > Date.now()
      );
      if (!stillActive) {
        const error = new Error("Capability grant was revoked while local authorization was pending.");
        error.code = "GRANT_INACTIVE";
        throw error;
      }
      return authorized;
    } catch (error) {
      try {
        this.#authority.revoke({
          grantId: request.grantId,
          actorParticipantId: this.#hostParticipantId,
          reasonCode: "host-revoked"
        });
        await this.#agent.revokeGrant(request.grantId);
        this.#knownGrants.delete(request.grantId);
      } catch {
        this.#forceStop();
      }
      throw error;
    }
  }

  async revokeGrant(grantId) {
    const grant = this.#knownGrants.get(grantId);
    if (!grant) return false;
    this.#authority.revoke({
      grantId,
      actorParticipantId: this.#hostParticipantId,
      reasonCode: "host-revoked"
    });
    try {
      await this.#agent.revokeGrant(grantId);
      this.#knownGrants.delete(grantId);
    } catch (error) {
      this.#forceStop();
      throw error;
    }
    return true;
  }

  async revokeParticipant(participantId, reasonCode = "participant-left") {
    const affected = [...this.#knownGrants.values()]
      .filter((grant) => grant.granteeParticipantId === participantId);
    const count = this.#authority.revokeParticipant({
      participantId,
      actorParticipantId: this.#hostParticipantId,
      reasonCode
    });
    try {
      for (const grant of affected) {
        await this.#agent.revokeGrant(grant.id);
        this.#knownGrants.delete(grant.id);
      }
    } catch (error) {
      this.#forceStop();
      throw error;
    }
    return count;
  }

  async revokeSession(reasonCode = "session-ended") {
    const affected = [...this.#knownGrants.values()];
    const count = this.#authority.revokeSession({
      actorParticipantId: this.#hostParticipantId,
      reasonCode
    });
    try {
      for (const grant of affected) {
        await this.#agent.revokeGrant(grant.id);
        this.#knownGrants.delete(grant.id);
      }
    } catch (error) {
      this.#forceStop();
      throw error;
    }
    return count;
  }

  async startTerminal({ grantId, terminalId, cwd }) {
    this.#assertAvailable();
    let canonicalWorkingDirectory;
    try { canonicalWorkingDirectory = realpathSync(cwd); }
    catch { throw new Error("The selected terminal working directory is unavailable."); }
    const resourceId = createHash("sha256").update(canonicalWorkingDirectory).digest("hex");
    const grant = this.#authority.getActiveGrants().find((item) =>
      item.id === grantId && item.capability === "terminal.session" &&
      item.resourceId === resourceId && item.actions.includes("start") &&
      item.actions.includes("input") && item.actions.includes("readOutput")
    );
    if (!grant) {
      throw new Error("An active host-approved grant for this exact workspace directory is required.");
    }
    try {
      // Re-resolve the grantee's current role immediately before starting the
      // local process; a grant can outlive the editor role that created it.
      await this.authorize({
        grantId,
        participantId: grant.granteeParticipantId,
        capability: "terminal.session",
        resourceId: grant.resourceId,
        action: "start"
      });
    } catch (error) {
      await this.revokeGrant(grantId).catch(() => this.#forceStop());
      throw error;
    }
    this.#assertAvailable();
    const stillActive = this.#authority.getActiveGrants().some((activeGrant) =>
      activeGrant.id === grantId &&
      activeGrant.granteeParticipantId === grant.granteeParticipantId &&
      activeGrant.capability === "terminal.session" &&
      activeGrant.resourceId === resourceId &&
      activeGrant.actions.includes("start") &&
      Date.parse(activeGrant.expiresAt) > Date.now()
    );
    if (!stillActive) {
      await this.revokeGrant(grantId).catch(() => this.#forceStop());
      const error = new Error("Terminal grant was revoked before local shell startup.");
      error.code = "GRANT_INACTIVE";
      throw error;
    }
    return this.#agent.startTerminal({ grantId, terminalId, cwd: canonicalWorkingDirectory });
  }

  async sendTerminalInput({ grantId, terminalId, participantId, dataBase64 }) {
    this.#assertAvailable();
    const grant = this.#knownGrants.get(grantId);
    if (!grant) throw new Error("Terminal grant is not registered on this host.");
    await this.authorize({
      grantId, participantId, capability: "terminal.session",
      resourceId: grant.resourceId, action: "input"
    });
    this.#assertAvailable();
    const stillActive = this.#authority.getActiveGrants().some((activeGrant) =>
      activeGrant.id === grantId &&
      activeGrant.granteeParticipantId === participantId &&
      activeGrant.capability === "terminal.session" &&
      activeGrant.resourceId === grant.resourceId &&
      activeGrant.actions.includes("input") &&
      Date.parse(activeGrant.expiresAt) > Date.now()
    );
    if (!stillActive || this.#knownGrants.get(grantId) !== grant) {
      await this.revokeGrant(grantId).catch(() => this.#forceStop());
      const error = new Error("Terminal grant was revoked before local input was forwarded.");
      error.code = "GRANT_INACTIVE";
      throw error;
    }
    return this.#agent.sendTerminalInput({ grantId, terminalId, participantId, dataBase64 });
  }

  async sendHostTerminalInput({ grantId, terminalId, dataBase64 }) {
    this.#assertAvailable();
    const grant = this.#knownGrants.get(grantId);
    const activeGrant = this.#authority.getActiveGrants().find((item) =>
      item.id === grantId &&
      item.hostParticipantId === this.#hostParticipantId &&
      item.capability === "terminal.session" &&
      item.resourceId === grant?.resourceId &&
      item.actions.includes("input") &&
      Date.parse(item.expiresAt) > Date.now()
    );
    if (!grant || grant.hostParticipantId !== this.#hostParticipantId ||
        grant.capability !== "terminal.session" || !grant.actions.includes("input") ||
        Date.parse(grant.expiresAt) <= Date.now() || !activeGrant) {
      if (grant && !activeGrant) {
        await this.revokeGrant(grantId).catch(() => this.#forceStop());
      }
      throw new Error("Local host input is outside an active terminal grant.");
    }
    return this.#agent.sendHostTerminalInput({ grantId, terminalId, dataBase64 });
  }

  async closeTerminal({ grantId, terminalId }) {
    this.#assertAvailable();
    try {
      return await this.#agent.closeTerminal({ grantId, terminalId });
    } finally {
      await this.revokeGrant(grantId);
    }
  }

  async emergencyStop() {
    if (this.#stopped) return false;
    await this.#authority.emergencyStop({ actorParticipantId: this.#hostParticipantId });
    try {
      await this.#agent.emergencyStop();
      this.#stopped = true;
      this.#stoppedReason = "EMERGENCY_STOP";
      this.emit("stopped", { reasonCode: "emergency-stop" });
    } catch {
      this.#forceStop();
    }
    return true;
  }

  async resetEmergencyStop() {
    if (!this.#agent.ready) {
      throw new Error("The local agent must be restarted before capabilities can resume.");
    }
    await this.#authority.resetEmergencyStop({
      actorParticipantId: this.#hostParticipantId
    });
    try {
      await this.#agent.resetEmergencyStop({ locallyApproved: true });
    } catch (error) {
      this.#agent.forceTerminate?.();
      throw error;
    }
    this.#stopped = false;
    this.#stoppedReason = null;
    return true;
  }

  getActiveGrants() {
    return this.#authority.getActiveGrants();
  }

  get stopped() {
    return this.#stopped;
  }
}
