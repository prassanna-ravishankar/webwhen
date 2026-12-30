import React, { useEffect, useState } from 'react';
import { Switch } from '@/components/torale';
import { useApi } from '@/hooks/useApi';
import { getErrorMessage } from '@/lib/utils';
import styles from './Settings.module.css';

/** Whether webwhen emails this user at all. Off is also what an email's unsubscribe link sets. */
export const WatchEmailsToggle: React.FC = () => {
  const api = useApi();
  // null until loaded: the switch must not show a state it doesn't know.
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let stale = false;
    api
      .getEmailPreferences()
      .then((p) => !stale && setEnabled(p.watch_emails))
      .catch((err) => !stale && setError(getErrorMessage(err, 'Failed to load email settings')));
    return () => {
      stale = true;
    };
  }, [api]);

  const handleChange = async (next: boolean) => {
    if (isSaving) return;
    setIsSaving(true);
    setError(null);
    try {
      setEnabled((await api.updateEmailPreferences(next)).watch_emails);
    } catch (err) {
      setError(getErrorMessage(err, 'Failed to save email settings'));
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className={styles.toggleRow} style={{ marginBottom: 16 }}>
      <div>
        <label htmlFor="watch-emails" className={styles.toggleLabel}>
          Email me when a watch triggers
        </label>
        <div className={styles.toggleHint}>
          {error ? (
            <span role="alert" style={{ color: 'var(--ww-danger)' }}>
              {error}
            </span>
          ) : enabled === null ? (
            'Loading…'
          ) : enabled === false ? (
            'Off. webwhen keeps watching, and webhooks still send.'
          ) : (
            'Applies to every watch and every address below.'
          )}
        </div>
      </div>
      {/* Not disabled while saving: that would drop keyboard focus. */}
      {enabled !== null && (
        <Switch id="watch-emails" checked={enabled} onCheckedChange={handleChange} aria-busy={isSaving} />
      )}
    </div>
  );
};
