<?php
/**
 * The settings page (WooCommerce > Bodhinox Connect), the order webhooks and the signed requests.
 *
 * Options: bodhinox_connect { url, secret, webhooks } is not autoloaded and the secret is never printed back;
 * bodhinox_connect_label (the checkout box's text) exists only while a store is connected.
 *
 * @package BodhinoxConnect
 */

defined( 'ABSPATH' ) || exit;

/**
 * Settings, webhooks and signing.
 */
class Bodhinox_Connect_Settings {

	const OPTION     = 'bodhinox_connect';
	const LABEL      = 'bodhinox_connect_label';
	const PAGE       = 'bodhinox-connect';
	const CAPABILITY = 'manage_woocommerce';
	const URL        = '#^https://[^/\s?\#@]+/api/integrations/woocommerce/webhook/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$#i';
	const SECRET     = '/^[A-Za-z0-9_-]{20,100}$/';

	/**
	 * Registers the admin hooks.
	 */
	public static function init() {
		add_action( 'admin_menu', array( __CLASS__, 'menu' ), 60 );
		add_action( 'admin_post_bodhinox_connect_save', array( __CLASS__, 'save' ) );
		add_action( 'admin_post_bodhinox_connect_test', array( __CLASS__, 'test' ) );
		add_action( 'admin_post_bodhinox_connect_disconnect', array( __CLASS__, 'disconnect' ) );
	}

	/**
	 * The saved connection.
	 *
	 * @return array{url:string,secret:string,webhooks:int[]}
	 */
	private static function connection() {
		$saved = get_option( self::OPTION, array() );
		return wp_parse_args(
			is_array( $saved ) ? $saved : array(),
			array(
				'url'      => '',
				'secret'   => '',
				'webhooks' => array(),
			)
		);
	}

	/**
	 * The text of the checkout box; '' while no store is connected.
	 *
	 * @return string
	 */
	public static function label() {
		return (string) get_option( self::LABEL, '' );
	}

	/**
	 * The box's text before the admin changes it.
	 *
	 * @return string
	 */
	private static function default_label() {
		return __( 'Send me order updates and offers on WhatsApp', 'bodhinox-connect' );
	}

	/**
	 * The signature of a message with this store's secret; '' while no store is connected.
	 *
	 * @param string $prefix Keeps one kind of message apart from the others, which use the same secret.
	 * @param string $body   The exact body.
	 * @return string
	 */
	public static function sign( $prefix, $body ) {
		$secret = self::connection()['secret'];
		// phpcs:ignore WordPress.PHP.DiscouragedPHPFunctions.obfuscation_base64_encode
		return '' === $secret ? '' : base64_encode( hash_hmac( 'sha256', $prefix . $body, $secret, true ) );
	}

	/**
	 * Sends one signed message to the cart address.
	 *
	 * @param array $data     The message, without version and time.
	 * @param bool  $blocking Whether to wait for the answer.
	 * @return array|WP_Error|null Null while no store is connected.
	 */
	public static function send( array $data, $blocking = false ) {
		$connection = self::connection();
		if ( '' === $connection['url'] || '' === $connection['secret'] ) {
			return null;
		}
		$body = wp_json_encode(
			array_merge(
				array(
					'v'       => 1,
					'sent_at' => time(),
				),
				$data
			)
		);
		if ( false === $body ) {
			return null;
		}
		// The prefix keeps this signature apart from an order webhook's, which uses the same secret.
		$signature = self::sign( "bodhinox-cart-v1\n", $body );
		return wp_remote_post(
			str_replace( '/webhook/', '/cart/', $connection['url'] ),
			array(
				'blocking'    => $blocking,
				'timeout'     => $blocking ? 10 : 3,
				'redirection' => 0,
				'headers'     => array(
					'Content-Type'         => 'application/json',
					'X-Bodhinox-Signature' => $signature,
				),
				'body'        => $body,
			)
		);
	}

	/**
	 * The admin notice on a WooCommerce that is too old for cart reminders.
	 */
	public static function old_woocommerce() {
		if ( ! current_user_can( self::CAPABILITY ) ) {
			return;
		}
		/* translators: %s: WooCommerce version. */
		$text = sprintf( __( 'Bodhinox Connect needs WooCommerce %s or newer for the WhatsApp box and cart reminders. Please update WooCommerce. Order messages still work.', 'bodhinox-connect' ), BODHINOX_CONNECT_MIN_WC );
		echo '<div class="notice notice-warning"><p>' . esc_html( $text ) . '</p></div>';
	}

	/**
	 * Adds the page under the WooCommerce menu.
	 */
	public static function menu() {
		add_submenu_page( 'woocommerce', __( 'Bodhinox Connect', 'bodhinox-connect' ), __( 'Bodhinox Connect', 'bodhinox-connect' ), self::CAPABILITY, self::PAGE, array( __CLASS__, 'render' ) );
	}

	/**
	 * Stops anybody who may not change the settings, or a forged form.
	 *
	 * @param string $action The form's action.
	 */
	private static function guard( $action ) {
		if ( ! current_user_can( self::CAPABILITY ) ) {
			wp_die( esc_html__( 'You are not allowed to do this.', 'bodhinox-connect' ), '', array( 'response' => 403 ) );
		}
		check_admin_referer( $action );
	}

	/**
	 * Back to the page with one of the notices() codes.
	 *
	 * @param string $notice The code.
	 */
	private static function back( $notice ) {
		wp_safe_redirect( add_query_arg( 'bodhinox_notice', $notice, admin_url( 'admin.php?page=' . self::PAGE ) ) );
		exit;
	}

	/**
	 * Saves the connection, (re)creates the two order webhooks when it changed and switches them on again otherwise.
	 */
	public static function save() {
		self::guard( 'bodhinox_connect_save' );
		// phpcs:disable WordPress.Security.NonceVerification.Missing -- checked in guard().
		$url    = isset( $_POST['bodhinox_url'] ) ? trim( sanitize_text_field( wp_unslash( $_POST['bodhinox_url'] ) ) ) : '';
		$secret = isset( $_POST['bodhinox_secret'] ) ? trim( sanitize_text_field( wp_unslash( $_POST['bodhinox_secret'] ) ) ) : '';
		$label  = isset( $_POST['bodhinox_label'] ) ? trim( sanitize_text_field( wp_unslash( $_POST['bodhinox_label'] ) ) ) : '';
		// phpcs:enable
		$old = self::connection();
		if ( ! preg_match( self::URL, $url ) ) {
			self::back( 'url' );
		}
		// An empty field keeps the saved secret, but only for the same address: every store has its own.
		if ( '' === $secret && $url === $old['url'] ) {
			$secret = $old['secret'];
		}
		if ( ! preg_match( self::SECRET, $secret ) ) {
			self::back( 'secret' );
		}
		$webhooks = $old['webhooks'];
		if ( $url !== $old['url'] || $secret !== $old['secret'] || ! self::webhooks_exist( $webhooks ) ) {
			self::delete_webhooks( $webhooks );
			$webhooks = self::create_webhooks( $url, $secret );
		} else {
			self::enable_webhooks( $webhooks );
		}
		update_option(
			self::OPTION,
			array(
				'url'      => $url,
				'secret'   => $secret,
				'webhooks' => $webhooks,
			),
			false
		);
		update_option( self::LABEL, '' !== $label ? $label : self::default_label() );
		self::back( 'saved' );
	}

	/**
	 * Removes the webhooks and forgets the connection.
	 */
	public static function disconnect() {
		self::guard( 'bodhinox_connect_disconnect' );
		$connection = self::connection();
		self::delete_webhooks( $connection['webhooks'] );
		delete_option( self::OPTION );
		delete_option( self::LABEL );
		self::back( 'disconnected' );
	}

	/**
	 * Sends a signed ping and reports what the answer means.
	 */
	public static function test() {
		self::guard( 'bodhinox_connect_test' );
		$response = self::send( array( 'type' => 'ping' ), true );
		if ( null === $response ) {
			self::back( 'url' );
		}
		if ( is_wp_error( $response ) ) {
			self::back( 'unreachable' );
		}
		$status = (int) wp_remote_retrieve_response_code( $response );
		$answer = json_decode( wp_remote_retrieve_body( $response ), true );
		if ( 200 === $status ) {
			self::back( 'connected' );
		}
		if ( 401 === $status ) {
			self::back( is_array( $answer ) && isset( $answer['code'] ) && 'stale' === $answer['code'] ? 'clock' : 'wrong_secret' );
		}
		self::back( 404 === $status ? 'not_on' : 'unreachable' );
	}

	/**
	 * Creates the order.created and order.updated webhooks.
	 *
	 * @param string $url    Delivery URL.
	 * @param string $secret Signing secret.
	 * @return int[] Their ids.
	 */
	private static function create_webhooks( $url, $secret ) {
		$ids = array();
		foreach ( array( 'order.created', 'order.updated' ) as $topic ) {
			$webhook = new WC_Webhook();
			$webhook->set_name( 'Bodhinox Connect: ' . $topic );
			$webhook->set_topic( $topic );
			$webhook->set_delivery_url( $url );
			$webhook->set_secret( $secret );
			$webhook->set_user_id( get_current_user_id() );
			$webhook->set_api_version( 'wp_api_v3' );
			$webhook->set_status( 'active' );
			$webhook->save();
			$ids[] = (int) $webhook->get_id();
		}
		return $ids;
	}

	/**
	 * Whether both saved webhooks are still there.
	 *
	 * @param int[] $ids Their ids.
	 * @return bool
	 */
	private static function webhooks_exist( array $ids ) {
		return 2 === count( array_filter( array_map( 'wc_get_webhook', $ids ) ) );
	}

	/**
	 * Switches the webhooks on again: WooCommerce disables one after repeated failed deliveries.
	 *
	 * @param int[] $ids Their ids.
	 */
	private static function enable_webhooks( array $ids ) {
		foreach ( $ids as $id ) {
			$webhook = wc_get_webhook( $id );
			if ( $webhook && 'active' !== $webhook->get_status() ) {
				$webhook->set_status( 'active' );
				$webhook->set_failure_count( 0 );
				$webhook->save();
			}
		}
	}

	/**
	 * Deletes the webhooks this plugin made.
	 *
	 * @param int[] $ids Their ids.
	 */
	private static function delete_webhooks( array $ids ) {
		foreach ( $ids as $id ) {
			$webhook = wc_get_webhook( $id );
			if ( $webhook ) {
				$webhook->delete( true );
			}
		}
	}

	/**
	 * Notice code => [ type, text ].
	 *
	 * @return array<string,array{string,string}>
	 */
	private static function notices() {
		return array(
			'saved'        => array( 'success', __( 'Saved. The order webhooks are set up. Press Test connection to check cart reminders.', 'bodhinox-connect' ) ),
			'disconnected' => array( 'success', __( 'Disconnected. The order webhooks were removed.', 'bodhinox-connect' ) ),
			'connected'    => array( 'success', __( 'Connected. Cart reminders can be sent.', 'bodhinox-connect' ) ),
			'url'          => array( 'error', __( 'Paste the delivery URL exactly as Bodhinox Connect shows it (Settings > Integrations > WooCommerce).', 'bodhinox-connect' ) ),
			'secret'       => array( 'error', __( 'Paste the secret Bodhinox Connect showed when you connected this store.', 'bodhinox-connect' ) ),
			'wrong_secret' => array( 'error', __( 'The secret is wrong. If you no longer have it, disconnect the store in Bodhinox Connect and connect it again.', 'bodhinox-connect' ) ),
			'clock'        => array( 'error', __( 'This server\'s clock is wrong by more than an hour. Ask your host to correct it.', 'bodhinox-connect' ) ),
			'not_on'       => array( 'warning', __( 'Cart reminders are not switched on for this workspace yet, or the store was disconnected in Bodhinox Connect.', 'bodhinox-connect' ) ),
			'unreachable'  => array( 'error', __( 'Bodhinox Connect could not be reached. Try again in a few minutes.', 'bodhinox-connect' ) ),
			'widget_saved'   => array( 'success', __( 'Chat widget saved.', 'bodhinox-connect' ) ),
			'widget_invalid' => array( 'error', __( 'Paste the website chat install code exactly as Bodhinox Connect shows it (Settings > Website chat).', 'bodhinox-connect' ) ),
		);
	}

	/**
	 * The page.
	 */
	public static function render() {
		if ( ! current_user_can( self::CAPABILITY ) ) {
			return;
		}
		$connection = self::connection();
		$connected  = '' !== $connection['url'];
		// phpcs:ignore WordPress.Security.NonceVerification.Recommended -- only picks a fixed text.
		$code    = isset( $_GET['bodhinox_notice'] ) ? sanitize_key( wp_unslash( $_GET['bodhinox_notice'] ) ) : '';
		$notices = self::notices();
		$label   = self::label();
		$post_to = admin_url( 'admin-post.php' );
		?>
		<div class="wrap">
			<h1><?php esc_html_e( 'Bodhinox Connect', 'bodhinox-connect' ); ?></h1>
			<?php if ( isset( $notices[ $code ] ) ) : ?>
				<div class="notice notice-<?php echo esc_attr( $notices[ $code ][0] ); ?>"><p><?php echo esc_html( $notices[ $code ][1] ); ?></p></div>
			<?php endif; ?>
			<p><?php esc_html_e( 'In Bodhinox Connect, open Settings > Integrations > WooCommerce, connect this store, and paste its delivery URL and secret here.', 'bodhinox-connect' ); ?></p>
			<form method="post" action="<?php echo esc_url( $post_to ); ?>">
				<input type="hidden" name="action" value="bodhinox_connect_save" />
				<?php wp_nonce_field( 'bodhinox_connect_save' ); ?>
				<table class="form-table" role="presentation">
					<tr>
						<th scope="row"><label for="bodhinox_url"><?php esc_html_e( 'Delivery URL', 'bodhinox-connect' ); ?></label></th>
						<td><input type="url" class="large-text code" id="bodhinox_url" name="bodhinox_url" required value="<?php echo esc_attr( $connection['url'] ); ?>" /></td>
					</tr>
					<tr>
						<th scope="row"><label for="bodhinox_secret"><?php esc_html_e( 'Secret', 'bodhinox-connect' ); ?></label></th>
						<td>
							<input type="password" class="regular-text code" id="bodhinox_secret" name="bodhinox_secret" autocomplete="off" />
							<?php if ( $connected ) : ?>
								<p class="description"><?php esc_html_e( 'A secret is saved. Leave this empty to keep it.', 'bodhinox-connect' ); ?></p>
							<?php endif; ?>
						</td>
					</tr>
					<tr>
						<th scope="row"><label for="bodhinox_label"><?php esc_html_e( 'Checkout box text', 'bodhinox-connect' ); ?></label></th>
						<td>
							<input type="text" class="large-text" id="bodhinox_label" name="bodhinox_label" maxlength="200" value="<?php echo esc_attr( '' !== $label ? $label : self::default_label() ); ?>" />
							<p class="description"><?php esc_html_e( 'Shoppers tick this box to agree to WhatsApp messages. This plugin never ticks it. The block checkout can open with a returning customer\'s own earlier choice; a cart reminder is sent only when the box is ticked in this visit.', 'bodhinox-connect' ); ?></p>
						</td>
					</tr>
				</table>
				<?php submit_button( __( 'Save', 'bodhinox-connect' ) ); ?>
			</form>
			<?php if ( $connected ) : ?>
				<form method="post" action="<?php echo esc_url( $post_to ); ?>" style="display:inline-block">
					<input type="hidden" name="action" value="bodhinox_connect_test" />
					<?php wp_nonce_field( 'bodhinox_connect_test' ); ?>
					<?php submit_button( __( 'Test connection', 'bodhinox-connect' ), 'secondary', 'submit', false ); ?>
				</form>
				<form method="post" action="<?php echo esc_url( $post_to ); ?>" style="display:inline-block">
					<input type="hidden" name="action" value="bodhinox_connect_disconnect" />
					<?php wp_nonce_field( 'bodhinox_connect_disconnect' ); ?>
					<?php submit_button( __( 'Disconnect', 'bodhinox-connect' ), 'delete', 'submit', false ); ?>
				</form>
			<?php endif; ?>
			<?php Bodhinox_Connect_Widget::render_form(); ?>
		</div>
		<?php
	}
}
