<?php
/**
 * The website chat widget (since 1.2.0): the install code pasted from Bodhinox Connect, printed in the shop's footer.
 *
 * Option: bodhinox_connect_widget { origin, key, on, popups }; popups (since 1.3.0) is on when it was never saved.
 * Only the parts of the code are kept (the app's https origin and
 * the widget's public key, which is not a secret), never the pasted text itself, and the footer prints exactly the
 * same tag the app shows: nothing else is ever output.
 *
 * @package BodhinoxConnect
 */

defined( 'ABSPATH' ) || exit;

/**
 * The chat widget setting.
 */
class Bodhinox_Connect_Widget {

	const OPTION  = 'bodhinox_connect_widget';
	const SNIPPET = '#^<script async src="(https://[^/\s"?\#@]+)/widget/v1\.js" data-bodhinox-widget="(wk_[A-Za-z0-9_-]{24})"></script>$#';

	/**
	 * Registers the save handler and the footer.
	 */
	public static function init() {
		add_action( 'admin_post_bodhinox_connect_widget', array( __CLASS__, 'save' ) );
		add_action( 'wp_footer', array( __CLASS__, 'output' ) );
	}

	/**
	 * The saved widget, or null.
	 *
	 * @return array{origin:string,key:string,on:bool,popups:bool}|null
	 */
	private static function saved() {
		$saved = get_option( self::OPTION );
		if ( ! is_array( $saved ) || empty( $saved['origin'] ) || empty( $saved['key'] ) ) {
			return null;
		}
		return array(
			'origin' => (string) $saved['origin'],
			'key'    => (string) $saved['key'],
			'on'     => ! empty( $saved['on'] ),
			'popups' => ! isset( $saved['popups'] ) || ! empty( $saved['popups'] ),
		);
	}

	/**
	 * Back to the settings page with a notice code.
	 *
	 * @param string $notice The code.
	 */
	private static function back( $notice ) {
		wp_safe_redirect( add_query_arg( 'bodhinox_notice', $notice, admin_url( 'admin.php?page=' . Bodhinox_Connect_Settings::PAGE ) ) );
		exit;
	}

	/**
	 * Saves the pasted code; an empty code removes the widget.
	 */
	public static function save() {
		if ( ! current_user_can( Bodhinox_Connect_Settings::CAPABILITY ) ) {
			wp_die( esc_html__( 'You are not allowed to do this.', 'bodhinox-connect' ), '', array( 'response' => 403 ) );
		}
		check_admin_referer( 'bodhinox_connect_widget' );
		// phpcs:disable WordPress.Security.NonceVerification.Missing -- checked above.
		// Not sanitize_text_field: it strips the tag. Only the matched parts are stored.
		// phpcs:ignore WordPress.Security.ValidatedSanitizedInput.InputNotSanitized
		$code   = isset( $_POST['bodhinox_widget_code'] ) ? trim( (string) wp_unslash( $_POST['bodhinox_widget_code'] ) ) : '';
		$on     = ! empty( $_POST['bodhinox_widget_on'] );
		$popups = ! empty( $_POST['bodhinox_widget_popups'] );
		// phpcs:enable WordPress.Security.NonceVerification.Missing
		if ( '' === $code ) {
			delete_option( self::OPTION );
			self::back( 'widget_saved' );
		}
		if ( ! preg_match( self::SNIPPET, $code, $m ) ) {
			self::back( 'widget_invalid' );
		}
		update_option(
			self::OPTION,
			array(
				'origin' => esc_url_raw( $m[1] ),
				'key'    => $m[2],
				'on'     => $on,
				'popups' => $popups,
			),
			false
		);
		self::back( 'widget_saved' );
	}

	/**
	 * The install code rebuilt from the saved parts (shown in the form).
	 *
	 * @param array{origin:string,key:string,on:bool,popups:bool} $saved The saved widget.
	 * @return string
	 */
	private static function snippet( array $saved ) {
		return '<script async src="' . $saved['origin'] . '/widget/v1.js" data-bodhinox-widget="' . $saved['key'] . '"></script>';
	}

	/**
	 * Prints the widget's script tag in the shop's footer while it is switched on.
	 */
	public static function output() {
		$saved = self::saved();
		if ( null === $saved || ! $saved['on'] || is_admin() ) {
			return;
		}
		$attributes = array(
			'src'                  => esc_url( $saved['origin'] . '/widget/v1.js' ),
			'async'                => true,
			'data-bodhinox-widget' => $saved['key'],
		);
		if ( ! $saved['popups'] ) {
			$attributes['data-bodhinox-popups'] = 'off';
		}
		wp_print_script_tag( $attributes );
	}

	/**
	 * The form on the settings page (a separate form with its own nonce).
	 */
	public static function render_form() {
		$saved = self::saved();
		?>
		<h2><?php esc_html_e( 'Website chat', 'bodhinox-connect' ); ?></h2>
		<p><?php esc_html_e( 'In Bodhinox Connect, open Settings > Website chat, choose your widget and copy its install code. Add this site\'s domain to its Allowed domains.', 'bodhinox-connect' ); ?></p>
		<form method="post" action="<?php echo esc_url( admin_url( 'admin-post.php' ) ); ?>">
			<input type="hidden" name="action" value="bodhinox_connect_widget" />
			<?php wp_nonce_field( 'bodhinox_connect_widget' ); ?>
			<table class="form-table" role="presentation">
				<tr>
					<th scope="row"><label for="bodhinox_widget_code"><?php esc_html_e( 'Install code', 'bodhinox-connect' ); ?></label></th>
					<td><textarea class="large-text code" rows="3" id="bodhinox_widget_code" name="bodhinox_widget_code"><?php echo esc_textarea( null === $saved ? '' : self::snippet( $saved ) ); ?></textarea>
						<p class="description"><?php esc_html_e( 'Leave empty and save to remove the chat widget.', 'bodhinox-connect' ); ?></p></td>
				</tr>
				<tr>
					<th scope="row"><?php esc_html_e( 'Chat widget', 'bodhinox-connect' ); ?></th>
					<td><label><input type="checkbox" name="bodhinox_widget_on" value="1" <?php checked( null !== $saved && $saved['on'] ); ?> /> <?php esc_html_e( 'Show the chat widget', 'bodhinox-connect' ); ?></label><br />
						<label><input type="checkbox" name="bodhinox_widget_popups" value="1" <?php checked( null === $saved || $saved['popups'] ); ?> /> <?php esc_html_e( 'Show pop-ups on this site', 'bodhinox-connect' ); ?></label></td>
				</tr>
			</table>
			<?php submit_button( __( 'Save chat widget', 'bodhinox-connect' ), 'primary', 'submit_widget' ); ?>
		</form>
		<?php
	}
}
