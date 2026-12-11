import { AuthError, hasSession, inviteLogin, isExplicitLogout, wechatBind, wechatLogin } from '../../lib/auth';
import { extractInvitationCode } from '../../lib/inviteCode';

Page({
  data: {
    phase: 'checking' as 'checking' | 'bind' | 'invite' | 'error',
    bindTicket: '',
    code: '',
    error: '',
    submitting: false,
    wechatAvailable: true,
  },

  onLoad(options?: Record<string, string | undefined>) {
    if (hasSession()) {
      wx.reLaunch({ url: '/pages/home/home' });
      return;
    }
    if (options?.logout === '1' || isExplicitLogout()) {
      this.setData({
        phase: 'invite',
        wechatAvailable: true,
        error: '',
      });
      return;
    }
    void this.tryWechatLogin();
  },

  async tryWechatLogin() {
    this.setData({ phase: 'checking', error: '' });
    try {
      const res = await wechatLogin();
      if (res.status === 'ok') {
        wx.reLaunch({ url: '/pages/home/home?login=1' });
        return;
      }
      this.setData({
        phase: 'bind',
        bindTicket: res.bindTicket,
        wechatAvailable: true,
      });
    } catch (caught) {
      if (caught instanceof AuthError && caught.code === 'wechat_not_configured') {
        this.setData({
          phase: 'invite',
          wechatAvailable: false,
          error: '',
        });
        return;
      }
      this.setData({
        phase: 'error',
        error: caught instanceof Error ? caught.message : '微信登录失败，请重试。',
      });
    }
  },

  onRetryWechat() {
    void this.tryWechatLogin();
  },

  onSwitchToInvite() {
    this.setData({ phase: 'invite', error: '' });
  },

  onCodeInput(e: WechatMiniprogram.Input) {
    this.setData({ code: e.detail.value.toUpperCase(), error: '' });
  },

  onScanCode() {
    wx.scanCode({
      onlyFromCamera: false,
      success: res => {
        const extracted = extractInvitationCode(res.result || '');
        if (extracted) {
          this.setData({ code: extracted, error: '' });
          wx.showToast({ title: '已识别邀请码', icon: 'success' });
        } else {
          this.setData({ error: '二维码里没有找到有效邀请码，请手动输入。' });
        }
      },
    });
  },

  async onSubmit() {
    if (this.data.submitting) return;
    const raw = this.data.code.trim();
    if (!raw) {
      this.setData({ error: '请输入 12 位邀请码。' });
      return;
    }
    this.setData({ submitting: true, error: '' });
    try {
      if (this.data.phase === 'bind' && this.data.bindTicket) {
        await wechatBind(this.data.bindTicket, raw);
      } else {
        await inviteLogin(raw);
      }
      wx.reLaunch({ url: '/pages/home/home?login=1' });
    } catch (caught) {
      if (caught instanceof AuthError && caught.code === 'invalid_ticket') {
        this.setData({ error: caught.message });
        void this.tryWechatLogin();
        return;
      }
      this.setData({ error: caught instanceof Error ? caught.message : '验证失败，请重试。' });
    } finally {
      this.setData({ submitting: false });
    }
  },
});
