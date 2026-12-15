import $ from 'jquery';
import Notification from 'vj/components/notification';
import { NamedPage } from 'vj/misc/Page';
import { request } from 'vj/utils';

const page = new NamedPage('manage_user_import', () => {
  async function post(draft) {
    try {
      const res = await request.post('', {
        users: $('[name="users"]').val(),
        draft,
      });
      if (res.url) {
        window.location.href = res.url;
        return;
      }
      if (res.error) throw new Error(res.error?.message || res.error);

      const messages = res.messages || [];

      if (draft) {
        messages.unshift(`预览结果：${res.valid} 个有效账号`);
      } else {
        messages.unshift(`成功创建 ${res.created} 个账号`);
        if (res.created > 0) {
          Notification.success(`成功创建 ${res.created} 个账号`);
        } else {
          Notification.error('未创建任何账号');
        }
      }

      $('[name="messages"]').text(messages.join('\n'));
    } catch (error) {
      Notification.error(error.message);
    }
  }

  $('[name="preview"]').on('click', () => post(true));
  $('[name="submit"]').on('click', () => post(false));
});

export default page;
