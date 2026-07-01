import { useState, useCallback } from 'react';
import UploadPage from './pages/UploadPage';
import ReviewPage from './pages/ReviewPage';

export default function App() {
  const [jobIds, setJobIds] = useState<string[]>([]);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);

  const handleDone = useCallback((ids: string[]) => {
    setJobIds(ids);
    setSelectedJobId(ids[0] || null);
  }, []);

  const handleBack = useCallback(() => {
    setJobIds([]);
    setSelectedJobId(null);
  }, []);

  const handleJobChange = useCallback((id: string) => {
    setSelectedJobId(id);
  }, []);

  if (selectedJobId && jobIds.length > 0) {
    return (
      <ReviewPage
        jobIds={jobIds}
        selectedJobId={selectedJobId}
        onBack={handleBack}
        onJobChange={handleJobChange}
        onJobsUpdate={setJobIds}
      />
    );
  }
  return <UploadPage onDone={handleDone} />;
}
