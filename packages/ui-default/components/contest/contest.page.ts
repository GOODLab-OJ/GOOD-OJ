import $ from 'jquery';
import { ActionDialog } from 'vj/components/dialog';
import Notification from 'vj/components/notification';
import { AutoloadPage } from 'vj/misc/Page';
import { delay, i18n, request } from 'vj/utils';

const contestPage = new AutoloadPage('contestPage', () => {
  const $dialogBody = $('.dialog__body--contest-attend > div');
  if (!$dialogBody.length) return;
  const attendDialog = new ActionDialog({
    $body: $dialogBody,
    onDispatch(action) {
      if (action !== 'ok') return true;
      const $code = $dialogBody.find('[name="contest_attend_code"]');
      if ($code.length && !$code.val()?.toString().trim()) {
        Notification.error(i18n('Invitation code is required.'));
        return false;
      }
      return true;
    },
  });

  attendDialog.clear = function () {
    this.$dom.find('[name="contest_attend_code"]').val('');
    return this;
  };

  $('[data-contest-attend-form]').on('submit', async (ev) => {
    ev.preventDefault();
    const $form = $(ev.currentTarget);
    const params: Record<string, any> = { operation: 'attend' };

    if ($form.is('[data-contest-needs-dialog]')) {
      const action = await attendDialog.clear().open();
      if (action !== 'ok') return;
      const code = $dialogBody.find('[name="contest_attend_code"]').val();
      if (code) params.code = code.toString().trim();
    }

    request.post($form.attr('action') || '', params).then(() => {
      Notification.success(i18n('Successfully attended'));
      delay(1000).then(() => window.location.reload());
    }).catch((e) => {
      Notification.error(e.message || e);
    });
  });
});

export default contestPage;
