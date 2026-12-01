import React, { useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import TaskDetailsModal from '../components/TaskDetailsModal';
import TaskForm from '../components/TaskForm';
import { useCategories, useProjects, useTimeTracking } from '../hooks/useTasks';
import tasksAPI from '../services/tasksAPI';

function TaskDetailsPage() {
  const { taskId } = useParams();
  const navigate = useNavigate();
  const [task, setTask] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [isEditing, setIsEditing] = useState(false);
  const { projects } = useProjects();
  const { categories } = useCategories();
  const { startTimer } = useTimeTracking();

  const loadTask = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      setTask(await tasksAPI.getTaskById(taskId));
    } catch (loadError) {
      setError(loadError.message);
    } finally {
      setLoading(false);
    }
  }, [taskId]);

  useEffect(() => {
    loadTask();
  }, [loadTask]);

  const handleUpdateTask = async (taskData) => {
    try {
      await tasksAPI.updateTask(task.id, taskData);
      await loadTask();
      setIsEditing(false);
    } catch (updateError) {
      setError(updateError.message);
    }
  };

  const handleToggleTaskStatus = async (id, status) => {
    const updateData = { status };
    if (status === 'completed') {
      updateData.completedAt = new Date().toISOString();
    } else {
      updateData.completedAt = null;
    }

    try {
      await tasksAPI.updateTask(id, updateData);
      await loadTask();
    } catch (updateError) {
      setError(updateError.message);
    }
  };

  const handleToggleTaskCompletion = (id, isCompleted) => {
    return handleToggleTaskStatus(id, isCompleted ? 'completed' : 'todo');
  };

  const handleDeleteTask = async (id) => {
    try {
      await tasksAPI.deleteTask(id);
      navigate('/tasks', { replace: true });
    } catch (deleteError) {
      setError(deleteError.message);
    }
  };

  const handleStartTimer = async (selectedTask) => {
    try {
      await startTimer({
        description: `Working on: ${selectedTask.title}`,
        taskId: selectedTask.id,
        projectId: selectedTask.projectId
      });
    } catch (timerError) {
      setError(timerError.message);
    }
  };

  const handleBack = () => navigate('/tasks');

  if (loading) {
    return (
      <div className="p-6">
        <div className="max-w-4xl mx-auto animate-pulse">
          <div className="h-8 bg-gray-200 rounded w-1/3 mb-6"></div>
          <div className="bg-white rounded-lg shadow-sm border border-gray-200 p-6 space-y-4">
            <div className="h-6 bg-gray-200 rounded w-1/2"></div>
            <div className="h-4 bg-gray-200 rounded w-full"></div>
            <div className="h-4 bg-gray-200 rounded w-2/3"></div>
          </div>
        </div>
      </div>
    );
  }

  if (!task) {
    return (
      <div className="p-6">
        <div className="max-w-4xl mx-auto">
          <button
            type="button"
            onClick={handleBack}
            className="text-sm text-blue-600 hover:text-blue-800 mb-4"
          >
            Back to tasks
          </button>
          <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-4 text-red-700">
            {error || 'Task not found.'}
          </div>
        </div>
      </div>
    );
  }

  if (isEditing) {
    return (
      <div className="p-6">
        <div className="max-w-2xl mx-auto space-y-4">
          {error && (
            <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-4 text-red-700">
              {error}
            </div>
          )}
          <TaskForm
            task={task}
            onSubmit={handleUpdateTask}
            onCancel={() => {
              setIsEditing(false);
              setError(null);
            }}
            projects={projects}
            categories={categories}
          />
        </div>
      </div>
    );
  }

  return (
    <>
      {error && (
        <div role="alert" className="mx-4 mt-4 rounded-lg border border-red-200 bg-red-50 p-4 text-red-700">
          {error}
        </div>
      )}
      <TaskDetailsModal
        task={task}
        isOpen={true}
        pageLayout={true}
        onClose={handleBack}
        onEdit={() => setIsEditing(true)}
        onDelete={handleDeleteTask}
        onToggleStatus={handleToggleTaskStatus}
        onToggleCompletion={handleToggleTaskCompletion}
        onStartTimer={handleStartTimer}
      />
    </>
  );
}

export default TaskDetailsPage;
