const form = document.getElementById('adminLoginForm');
const messageEl = document.getElementById('loginMessage');
const submitBtn = document.getElementById('submitBtn');

function setMessage(text, type = 'info') {
  messageEl.textContent = text;
  messageEl.className = 'min-h-[20px] text-sm';
  if (type === 'error') {
    messageEl.classList.add('text-rose-400');
  } else if (type === 'success') {
    messageEl.classList.add('text-emerald-400');
  } else {
    messageEl.classList.add('text-slate-400');
  }
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();

  const identifier = String(document.getElementById('identifier').value || '').trim();
  const password = String(document.getElementById('password').value || '').trim();
  const otpCode = String(document.getElementById('otpCode').value || '').trim();

  if (!identifier || !password) {
    setMessage('Email and password are required.', 'error');
    return;
  }

  submitBtn.disabled = true;
  setMessage('Signing in...', 'info');

  try {
    // BitEgit backend login endpoint
    const response = await fetch('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: identifier.toLowerCase(), password, twoFaCode: otpCode || undefined })
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      if (data.code === '2FA_REQUIRED') {
        document.getElementById('otpCode').focus();
      }
      throw new Error(data.message || 'Login failed.');
    }

    const token = data.accessToken || data.data?.accessToken;
    const user  = data.user || data.data?.user;

    if (!token) throw new Error('No access token received.');

    // Check admin role
    if (!user?.role || !['admin','superadmin'].includes(user.role)) {
      throw new Error('Access denied. Admin role required.');
    }

    // Store JWT token for dashboard use
    localStorage.setItem('admin_token', token);
    localStorage.setItem('admin_user', JSON.stringify(user));

    setMessage('Login successful. Redirecting...', 'success');
    setTimeout(() => { window.location.href = '/admin-dashboard.html'; }, 800);

  } catch (error) {
    setMessage(error.message || 'Unable to login.', 'error');
  } finally {
    submitBtn.disabled = false;
  }
});
