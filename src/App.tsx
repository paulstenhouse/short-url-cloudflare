import { useState, useEffect } from 'react';
import { AdminAuth } from '@/components/AdminAuth';
import { LinkManager } from '@/components/LinkManager';
import { AnalyticsDashboard } from '@/components/AnalyticsDashboard';
import { ApiService, loadAdminKey, saveAdminKey } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Link, BarChart3, LogOut } from 'lucide-react';

function App() {
  const [adminKey, setAdminKey] = useState<string | null>(null);
  const [apiService, setApiService] = useState<ApiService | null>(null);
  const [activeTab, setActiveTab] = useState<'links' | 'analytics'>('links');

  useEffect(() => {
    // Old bookmarks may contain ?key=. Strip it without using it: the admin
    // key must never be part of a URL (history, logs, Referer headers).
    const url = new URL(window.location.href);
    if (url.searchParams.has('key')) {
      url.searchParams.delete('key');
      window.history.replaceState(null, '', url.pathname + url.search + url.hash);
    }
    const stored = loadAdminKey();
    if (stored) {
      setAdminKey(stored);
      setApiService(new ApiService(stored));
    }
  }, []);

  const handleAuthenticated = (key: string) => {
    saveAdminKey(key);
    setAdminKey(key);
    setApiService(new ApiService(key));
  };

  const handleLogout = () => {
    saveAdminKey(null);
    setAdminKey(null);
    setApiService(null);
    setActiveTab('links');
  };

  if (!adminKey || !apiService) {
    return <AdminAuth onAuthenticated={handleAuthenticated} />;
  }

  return (
    <div className="min-h-screen bg-gray-50 font-sans">
      <header className="bg-white shadow-sm border-b">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="flex justify-between items-center h-16">
            <div className="flex items-center">
              <h1 className="text-xl font-semibold text-gray-900">
                Short URL Admin
              </h1>
            </div>
            <div className="flex items-center gap-4">
              <nav className="flex gap-2">
                <Button
                  variant={activeTab === 'links' ? 'default' : 'ghost'}
                  onClick={() => setActiveTab('links')}
                  className="flex items-center gap-2"
                >
                  <Link className="h-4 w-4" />
                  Links
                </Button>
                <Button
                  variant={activeTab === 'analytics' ? 'default' : 'ghost'}
                  onClick={() => setActiveTab('analytics')}
                  className="flex items-center gap-2"
                >
                  <BarChart3 className="h-4 w-4" />
                  Analytics
                </Button>
              </nav>
              <Button variant="outline" onClick={handleLogout}>
                <LogOut className="h-4 w-4 mr-2" />
                Logout
              </Button>
            </div>
          </div>
        </div>
      </header>

      <main className="max-w-7xl mx-auto py-6 px-4 sm:px-6 lg:px-8">
        {activeTab === 'links' && <LinkManager apiService={apiService} />}
        {activeTab === 'analytics' && <AnalyticsDashboard apiService={apiService} />}
      </main>
    </div>
  );
}

export default App;
