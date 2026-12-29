export async function confirmTaskProposal({
  messageId, ownerUserId, proposal, controllers, updateProposal, createTask, notifyTasksUpdated,
}) {
  if (!proposal || ['saving', 'saved', 'cancelled'].includes(proposal.status)
    || controllers.has(messageId)) return false
  const controller = new AbortController()
  controllers.set(messageId, controller)
  updateProposal({ ...proposal, status: 'saving', error: '' })
  try {
    await createTask({
      title: proposal.title,
      description: proposal.description,
      dueAt: proposal.dueAt,
      timezone: proposal.timezone,
    }, { signal: controller.signal, idempotencyKey: proposal.confirmationKey })
    if (controller.signal.aborted || controllers.get(messageId) !== controller) return false
    updateProposal({ ...proposal, status: 'saved', error: '' })
    notifyTasksUpdated(ownerUserId)
    return true
  } catch (error) {
    if (!controller.signal.aborted && controllers.get(messageId) === controller) {
      updateProposal({
        ...proposal,
        status: 'pending',
        error: error.message || 'The task could not be saved. Review it and try again.',
      })
    }
    return false
  } finally {
    if (controllers.get(messageId) === controller) controllers.delete(messageId)
  }
}

export async function confirmTaskEditProposal({
  messageId, ownerUserId, proposal, controllers, updateProposal, updateTask, notifyTasksUpdated,
}) {
  if (!proposal || ['saving', 'saved', 'cancelled'].includes(proposal.status)
    || controllers.has(messageId)) return false
  const controller = new AbortController()
  controllers.set(messageId, controller)
  updateProposal({ ...proposal, status: 'saving', error: '' })
  try {
    await updateTask(proposal.taskId, proposal.updates, {
      signal: controller.signal,
      idempotencyKey: proposal.confirmationKey,
      expectedUpdatedAt: proposal.expectedUpdatedAt,
    })
    if (controller.signal.aborted || controllers.get(messageId) !== controller) return false
    updateProposal({ ...proposal, status: 'saved', error: '' })
    notifyTasksUpdated(ownerUserId)
    return true
  } catch (error) {
    if (!controller.signal.aborted && controllers.get(messageId) === controller) {
      updateProposal({
        ...proposal,
        status: 'pending',
        error: error.message || 'The task could not be updated. Review it and try again.',
      })
    }
    return false
  } finally {
    if (controllers.get(messageId) === controller) controllers.delete(messageId)
  }
}

export function cancelTaskProposal(proposal, updateProposal) {
  if (!proposal || ['saving', 'saved', 'cancelled'].includes(proposal.status)) return false
  updateProposal({ ...proposal, status: 'cancelled', error: '' })
  return true
}

export async function confirmTaskDeleteProposal({
  messageId, ownerUserId, proposal, controllers, updateProposal, deleteTask, notifyTasksUpdated,
}) {
  if (!proposal || ['saving', 'saved', 'cancelled'].includes(proposal.status)
    || controllers.has(messageId)) return false
  const controller = new AbortController()
  controllers.set(messageId, controller)
  updateProposal({ ...proposal, status: 'saving', error: '' })
  try {
    await deleteTask(proposal.taskId, {
      signal: controller.signal,
      idempotencyKey: proposal.confirmationKey,
      expectedUpdatedAt: proposal.expectedUpdatedAt,
    })
    if (controller.signal.aborted || controllers.get(messageId) !== controller) return false
    updateProposal({ ...proposal, status: 'saved', error: '' })
    notifyTasksUpdated(ownerUserId)
    return true
  } catch (error) {
    if (!controller.signal.aborted && controllers.get(messageId) === controller) {
      updateProposal({
        ...proposal,
        status: 'pending',
        error: error.message || 'The task could not be deleted. Review it and try again.',
      })
    }
    return false
  } finally {
    if (controllers.get(messageId) === controller) controllers.delete(messageId)
  }
}

export async function confirmActionProposal({
  messageId, ownerUserId, proposal, controllers, updateProposal, executeAction, notifyTasksUpdated,
}) {
  if (!proposal || ['saving', 'saved', 'cancelled'].includes(proposal.status)
    || controllers.has(messageId)) return false
  const controller = new AbortController()
  controllers.set(messageId, controller)
  updateProposal({ ...proposal, status: 'saving', error: '' })
  try {
    await executeAction(proposal, { signal: controller.signal })
    if (controller.signal.aborted || controllers.get(messageId) !== controller) return false
    updateProposal({ ...proposal, status: 'saved', error: '' })
    if (proposal.kind !== 'memory_save') notifyTasksUpdated(ownerUserId)
    return true
  } catch (error) {
    if (!controller.signal.aborted && controllers.get(messageId) === controller) {
      updateProposal({
        ...proposal,
        status: 'pending',
        error: error.message || 'The action could not be executed. Review it and try again.',
      })
    }
    return false
  } finally {
    if (controllers.get(messageId) === controller) controllers.delete(messageId)
  }
}

export async function confirmStudyProposal({
  messageId, proposal, controllers, updateProposal, createStudySession, onSessionCreated,
}) {
  if (!proposal || ['saving', 'saved', 'cancelled'].includes(proposal.status)
    || controllers.has(messageId)) return false
  const controller = new AbortController()
  controllers.set(messageId, controller)
  updateProposal({ ...proposal, status: 'saving', error: '' })
  try {
    // The proposal confirmation key is the study API Idempotency-Key,
    // so a double confirm creates exactly one session.
    const session = await createStudySession({
      topic: proposal.topic,
      durationMinutes: proposal.durationMinutes,
    }, { signal: controller.signal, idempotencyKey: proposal.confirmationKey })
    if (controller.signal.aborted || controllers.get(messageId) !== controller) return false
    updateProposal({ ...proposal, status: 'saved', error: '', sessionId: session.id })
    onSessionCreated?.(session)
    return true
  } catch (error) {
    if (!controller.signal.aborted && controllers.get(messageId) === controller) {
      updateProposal({
        ...proposal,
        status: 'pending',
        error: error.message || 'The study session could not be created. Review it and try again.',
      })
    }
    return false
  } finally {
    if (controllers.get(messageId) === controller) controllers.delete(messageId)
  }
}
