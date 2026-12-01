'use client';

/**
 * Entry point for the learning-side loop. Intentionally independent of the
 * workbench / agent runtime (which are disabled on this machine): grading is
 * the only backend call, through the already-existing `/api/quiz-grade`.
 */
import { StudyLoopClient } from '@/components/study/study-loop-client';
import { useParams } from 'next/navigation';

export default function StudyCoursePage() {
  const params = useParams<{ courseId: string }>();
  return <StudyLoopClient courseId={params.courseId} />;
}
